package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func runWith(ctx context.Context, env map[string]string, args ...string) (string, error) {
	var out bytes.Buffer
	err := run(ctx, args, func(name string) string { return env[name] }, &out)
	return out.String(), err
}

func TestValidateAcceptsTheExample(t *testing.T) {
	out, err := runWith(t.Context(), map[string]string{
		"TOPOLOGY_FILE": "testdata/topology.yml", "FACTS_FILE": "testdata/facts.json",
	}, "-validate")
	if err != nil || !strings.Contains(out, "3 machines") {
		t.Errorf("got %q and %v, want the example to be fine", out, err)
	}
}

func TestBadSettingsStopIt(t *testing.T) {
	for name, env := range map[string]map[string]string{
		"no topology file":   {"TOPOLOGY_FILE": "testdata/nope.yml"},
		"named facts absent": {"FACTS_FILE": "testdata/nope.json"},
		"Prometheus address": {"PROMETHEUS_URL": "192.0.2.1:9090"},
		"Loki address":       {"LOKI_URL": "file:///x"},
		"interval":           {"CHECK_EVERY": "often"},
		"interval too short": {"CHECK_EVERY": "1ms"},
	} {
		if env["TOPOLOGY_FILE"] == "" {
			env["TOPOLOGY_FILE"] = "testdata/topology.yml"
		}
		if _, err := runWith(t.Context(), env, "-validate"); err == nil {
			t.Errorf("%s: accepted %v", name, env)
		}
	}
}

func TestHealthcheckAgainstARunningServer(t *testing.T) {
	listen := gone(t)
	env := map[string]string{"TOPOLOGY_FILE": "testdata/topology.yml", "LISTEN": listen}
	if _, err := runWith(t.Context(), env, "-healthcheck"); err == nil {
		t.Error("said a server that isn't there is fine")
	}

	ctx, stop := context.WithCancel(t.Context())
	stopped := make(chan error)
	go func() {
		_, err := runWith(ctx, env)
		stopped <- err
	}()
	var err error
	for range 100 {
		if _, err = runWith(t.Context(), env, "-healthcheck"); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Errorf("said a running server isn't fine: %v", err)
	}
	stop()
	if err := <-stopped; err != nil {
		t.Errorf("stopped with %v, want a clean stop", err)
	}
}

func TestHealthcheckNeedsA200(t *testing.T) {
	sick := httptest.NewServer(http.NotFoundHandler())
	defer sick.Close()
	if _, err := runWith(t.Context(), map[string]string{"LISTEN": strings.TrimPrefix(sick.URL, "http://")}, "-healthcheck"); err == nil {
		t.Error("said a server that answers 404 is fine")
	}
}
