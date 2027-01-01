package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func get(t *testing.T, handler http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, httptest.NewRequest(http.MethodGet, path, nil))
	return res
}

func sameJSON(t *testing.T, got, want string) {
	t.Helper()
	var g, w any
	if err := json.Unmarshal([]byte(got), &g); err != nil {
		t.Fatalf("%v in %s", err, got)
	}
	if err := json.Unmarshal([]byte(want), &w); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(g, w) {
		t.Errorf("got  %s\nwant %s", got, want)
	}
}

func TestMapMergesBothFiles(t *testing.T) {
	m := mustLoad(t, `
title: Example
machines: [{id: attic, name: Attic, address: 192.0.2.10, about: Old., checks: [{reach: "192.0.2.10:22"}]}, {id: shed, name: Shed}]
nodes:
  - {id: films, name: Films, on: attic, kind: service, group: Media, about: Plays., open: "http://192.0.2.10/", containers: [films], checks: [{unit: x.service}]}
  - {id: visitors, name: Visitors, on: outside, kind: outside}
links: [{from: visitors, to: films, kind: public, about: Watch.}]`, `{"containers": [
  {"name": "films", "machine": "attic", "source": "s", "image": "films:1", "ports": ["8096"], "networks": ["n"], "storage": ["/srv/films"]},
  {"name": "films", "machine": "shed", "source": "s", "image": "films:2"}]}`)

	sameJSON(t, get(t, newHandler(newChecker(m)), "/api/map").Body.String(), `{"version": "`+m.Version+`",
"title": "Example",
"machines": [{"id": "attic", "name": "Attic", "address": "192.0.2.10", "about": "Old."}, {"id": "shed", "name": "Shed", "address": "", "about": ""}],
"nodes": [
  {"id": "films", "name": "Films", "on": "attic", "kind": "service", "group": "Media", "about": "Plays.", "open": "http://192.0.2.10/", "off": "",
   "containers": [{"name": "films", "image": "films:1", "ports": ["8096"], "networks": ["n"], "storage": ["/srv/films"]}]},
  {"id": "visitors", "name": "Visitors", "on": "outside", "kind": "outside", "group": "", "about": "", "open": "", "off": "", "containers": []},
  {"id": "container:shed/films", "name": "films", "on": "shed", "kind": "service", "group": "Not described yet", "about": "", "open": "", "off": "",
   "containers": [{"name": "films", "image": "films:2", "ports": [], "networks": [], "storage": []}]}],
"links": [{"from": "visitors", "to": "films", "kind": "public", "about": "Watch."}]}`)
}

func TestMapWithoutFacts(t *testing.T) {
	m := mustLoad(t, "machines: [{id: attic, name: Attic}]\nnodes: [{id: films, name: Films, on: attic, kind: service, containers: [films]}]", "")
	sameJSON(t, get(t, newHandler(newChecker(m)), "/api/map").Body.String(), `{"version": "`+m.Version+`","title": "",
"machines": [{"id": "attic", "name": "Attic", "address": "", "about": ""}],
"nodes": [{"id": "films", "name": "Films", "on": "attic", "kind": "service", "group": "", "about": "", "open": "", "off": "",
  "containers": [{"name": "films", "image": "", "ports": [], "networks": [], "storage": []}]}],
"links": []}`)
}

func TestLogs(t *testing.T) {
	c := newChecker(nodeWith(t, `containers: [films, "odd.name\"}"]`))
	at := time.Date(2026, 12, 30, 12, 0, 0, 123456789, time.UTC)
	loki, asked := fakeLoki(t, entry{at.Add(time.Second), "films", "<b>second</b>"}, entry{at, `odd.name"}`, "first"})
	c.Loki = loki
	sameJSON(t, get(t, newHandler(c), "/api/logs?node=it").Body.String(), `{"lines": [
{"at": "2026-12-30T12:00:00.123Z", "container": "odd.name\"}", "text": "first"},
{"at": "2026-12-30T12:00:01.123Z", "container": "films", "text": "<b>second</b>"}]}`)

	query := asked.Load()
	// A dot in a name must match only a dot, and a quote must not end the string.
	if want := `{host="attic",container=~"films|odd\\.name\"\\}",stream=~".+"}`; !strings.HasPrefix(query.Get("query"), want) {
		t.Errorf("asked Loki for %s, want it to start with %s", query.Get("query"), want)
	}
	if query.Get("limit") != "100" || query.Get("direction") != "backward" {
		t.Errorf("asked for limit %s going %s, want the newest 100", query.Get("limit"), query.Get("direction"))
	}
}

func TestLogsWithNothingToShow(t *testing.T) {
	loki, asked := fakeLoki(t)
	withLoki := newChecker(nodeWith(t, "about: no containers"))
	withLoki.Loki = loki
	withoutLoki := newChecker(nodeWith(t, "containers: [films]"))
	for name, c := range map[string]*Checker{"no containers": withLoki, "no Loki": withoutLoki} {
		res := get(t, newHandler(c), "/api/logs?node=it")
		if res.Code != http.StatusOK {
			t.Errorf("%s: status %d, want 200", name, res.Code)
		}
		sameJSON(t, res.Body.String(), `{"lines": []}`)
	}
	if asked.Load() != nil {
		t.Error("asked Loki about a node with no containers")
	}
}

func TestLogErrors(t *testing.T) {
	endless := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"data":{"result":[{"values":[["1","`))
		for chunk := []byte(strings.Repeat("x", 1<<20)); ; {
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
	}))
	defer endless.Close()
	c := newChecker(nodeWith(t, "containers: [films]"))
	for name, test := range map[string]struct {
		loki, node string
		want       int
	}{
		"unknown node":              {endless.URL, "nope", http.StatusNotFound},
		"no node":                   {endless.URL, "", http.StatusNotFound},
		"a machine":                 {endless.URL, "attic", http.StatusNotFound},
		"Loki refuses":              {"http://" + gone(t), "it", http.StatusBadGateway},
		"Loki's answer never stops": {endless.URL, "it", http.StatusBadGateway},
	} {
		c.Loki = Loki(test.loki)
		res := get(t, newHandler(c), "/api/logs?node="+test.node)
		var body struct{ Error string }
		if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil || res.Code != test.want || body.Error == "" {
			t.Errorf("%s: got %d %s, want %d and an error", name, res.Code, res.Body, test.want)
		}
	}
}

func TestLogQueriesAtOnceAreBounded(t *testing.T) {
	var now, most atomic.Int32
	loki := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := now.Add(1)
		for old := most.Load(); n > old && !most.CompareAndSwap(old, n); old = most.Load() {
		}
		time.Sleep(20 * time.Millisecond)
		now.Add(-1)
		w.Write([]byte(`{"data":{"result":[]}}`))
	}))
	defer loki.Close()
	c := newChecker(nodeWith(t, "containers: [films]"))
	c.Loki = Loki(loki.URL)
	handler := newHandler(c)
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() {
			if res := get(t, handler, "/api/logs?node=it"); res.Code != http.StatusOK {
				t.Errorf("status %d, want 200", res.Code)
			}
		})
	}
	wg.Wait()
	if n := most.Load(); n != 2 {
		t.Errorf("%d queries ran at once, want 2", n)
	}
}

func TestEveryAnswerHasTheSecurityHeaders(t *testing.T) {
	handler := newHandler(newChecker(nodeWith(t, "about: x")))
	for path, want := range map[string]int{
		"/": 200, "/healthz": 200, "/api/map": 200, "/api/health": 200, "/api/logs?node=nope": 404, "/nope": 404,
	} {
		res := get(t, handler, path)
		if res.Code != want {
			t.Errorf("%s: status %d, want %d", path, res.Code, want)
		}
		for header, value := range map[string]string{
			"Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
			"X-Content-Type-Options":  "nosniff",
			"Referrer-Policy":         "no-referrer",
		} {
			if got := res.Header().Get(header); got != value {
				t.Errorf("%s: %s is %q", path, header, got)
			}
		}
	}
}

func TestOnlyGetIsAllowed(t *testing.T) {
	handler := newHandler(newChecker(nodeWith(t, "about: x")))
	for _, path := range []string{"/", "/api/map", "/api/health", "/api/logs?node=it", "/healthz"} {
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, httptest.NewRequest(http.MethodPost, path, nil))
		if res.Code != http.StatusMethodNotAllowed {
			t.Errorf("POST %s: status %d, want 405", path, res.Code)
		}
	}
}
