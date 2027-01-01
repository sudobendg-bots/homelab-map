package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// fakePrometheus answers the containers query and the units query with JSON
// lists of series, and counts how often it's asked.
func fakePrometheus(t *testing.T, containers, units string) (Prometheus, *atomic.Int32) {
	var asked atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		result := units
		if strings.Contains(r.URL.Query().Get("query"), "container_last_seen") {
			result = containers
		}
		fmt.Fprintf(w, `{"status":"success","data":{"resultType":"vector","result":[%s]}}`, result)
	}))
	t.Cleanup(server.Close)
	return Prometheus(server.URL), &asked
}

func series(host, name, value string) string {
	return fmt.Sprintf(`{"metric":{"host":%q,"name":%q},"value":[1700000000.5,%q]}`, host, name, value)
}

type entry struct {
	at              time.Time
	container, text string
}

// fakeLoki answers every query with the same entries, each in a stream of its
// own, and remembers the last query.
func fakeLoki(t *testing.T, entries ...entry) (Loki, *atomic.Pointer[url.Values]) {
	var last atomic.Pointer[url.Values]
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		last.Store(&query)
		streams := []any{}
		for _, e := range entries {
			streams = append(streams, map[string]any{
				"stream": map[string]string{"container": e.container},
				"values": [][]string{{strconv.FormatInt(e.at.UnixNano(), 10), e.text}},
			})
		}
		json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"result": streams}})
	}))
	t.Cleanup(server.Close)
	return Loki(server.URL), &last
}

// gone is the address of a server that has just stopped, so it refuses.
func gone(t *testing.T) string {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	return listener.Addr().String()
}

func newChecker(m *Map) *Checker {
	return &Checker{Map: m, Hub: "agent-hub", Every: 30 * time.Second, Timeout: 500 * time.Millisecond}
}

// health runs one round and reads its outcome the way the page does.
func health(t *testing.T, c *Checker) Health {
	t.Helper()
	c.Round(context.Background())
	return getHealth(t, c)
}

func getHealth(t *testing.T, c *Checker) Health {
	t.Helper()
	var h Health
	res := get(t, newHandler(c), "/api/health")
	if err := json.Unmarshal(res.Body.Bytes(), &h); err != nil {
		t.Fatal(err)
	}
	return h
}

// nodeWith is a map of one node, "it", on the machine "attic".
func nodeWith(t *testing.T, fields string) *Map {
	return mustLoad(t, "machines: [{id: attic, name: Attic}]\nnodes:\n  - {id: it, name: It, on: attic, kind: service, "+fields+"}", "")
}

func TestContainerAndUnitStates(t *testing.T) {
	const container, unit = "containers: [films]", "checks: [{unit: tunnel.service}]"
	for name, test := range map[string]struct {
		node, containers, units string
		want                    State
	}{
		"container running":                   {container, series("attic", "films", "1"), "", Up},
		"container missing, others there":     {container, series("attic", "vpn", "1"), "", Down},
		"container only on another machine":   {container, series("attic", "vpn", "1") + "," + series("shed", "films", "1"), "", Down},
		"no named containers on that machine": {container, series("shed", "films", "1"), "", Unknown},
		"no named containers at all":          {container, "", "", Unknown},
		"unit active":                         {unit, "", series("attic", "tunnel.service", "1"), Up},
		"unit not active":                     {unit, "", series("attic", "tunnel.service", "0"), Down},
		"unit missing":                        {unit, "", series("attic", "other.service", "1"), Unknown},
		"unit only on another machine":        {unit, "", series("shed", "tunnel.service", "1"), Unknown},
	} {
		t.Run(name, func(t *testing.T) {
			c := newChecker(nodeWith(t, test.node))
			c.Prom, _ = fakePrometheus(t, test.containers, test.units)
			if got := health(t, c).States["it"]; got.State != test.want || len(got.Checks) != 1 {
				t.Errorf("got %+v, want one check and %s", got, test.want)
			}
		})
	}
}

func TestMissingSourcesAreUnknownNotDown(t *testing.T) {
	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "no", http.StatusInternalServerError)
	}))
	defer broken.Close()
	garbled := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"data":{"result":[{"met`)
	}))
	defer garbled.Close()
	stop := make(chan struct{})
	silent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-stop }))
	defer silent.Close()
	defer close(stop)

	for name, address := range map[string]string{
		"not set up": "", "refusing": "http://" + gone(t), "failing": broken.URL, "garbled": garbled.URL, "silent": silent.URL,
	} {
		t.Run(name, func(t *testing.T) {
			c := newChecker(nodeWith(t, "containers: [films], checks: [{unit: tunnel.service}, {agent: gardener}]"))
			c.Prom, c.Loki = Prometheus(address), Loki(address)
			got := health(t, c).States["it"]
			if got.State != Unknown || len(got.Checks) != 3 {
				t.Fatalf("got %+v, want three checks and unknown", got)
			}
			for _, check := range got.Checks {
				if check.State != Unknown {
					t.Errorf("got %+v, want unknown", check)
				}
				if name == "refusing" && !strings.Contains(check.Detail, "connection refused") {
					t.Errorf("got %+v, want it to say the source refused", check)
				}
			}
		})
	}
}

func TestAgentStates(t *testing.T) {
	early, late := time.Now().Add(-2*time.Hour), time.Now().Add(-time.Hour)
	event := func(at time.Time, kind, from string) entry {
		return entry{at, "agent-hub", fmt.Sprintf(`{"ts":"x","kind":%q,"from":%q,"text":"peers: librarian"}`, kind, from)}
	}
	for name, test := range map[string]struct {
		log  []entry
		want State
	}{
		"connected":                    {[]entry{event(late, "connected", "gardener")}, Up},
		"disconnected":                 {[]entry{event(late, "disconnected", "gardener")}, Down},
		"came back":                    {[]entry{event(late, "connected", "gardener"), event(early, "disconnected", "gardener")}, Up},
		"went away":                    {[]entry{event(early, "connected", "gardener"), event(late, "disconnected", "gardener")}, Down},
		"never seen":                   {nil, Unknown},
		"gone since the hub restarted": {[]entry{event(early, "connected", "gardener"), {late, "agent-hub", "agent-hub listening on :8790"}}, Down},
		"back since the hub restarted": {[]entry{{early, "agent-hub", "agent-hub listening on :8790"}, event(late, "connected", "gardener")}, Up},
		"a message about listening":    {[]entry{event(early, "connected", "gardener"), {late, "agent-hub", `{"kind":"message","from":"librarian","text":"x listening on y"}`}}, Up},
		"only another agent":           {[]entry{event(late, "connected", "librarian")}, Unknown},
		"a message that mentions it":   {[]entry{{late, "agent-hub", `{"kind":"message","from":"gardener","text":"\"kind\":\"disconnected\""}`}, event(early, "connected", "gardener")}, Up},
		"a line that isn't JSON":       {[]entry{{late, "agent-hub", `gardener disconnected`}}, Unknown},
	} {
		t.Run(name, func(t *testing.T) {
			c := newChecker(nodeWith(t, "checks: [{agent: gardener}]"))
			c.Loki, _ = fakeLoki(t, test.log...)
			if got := health(t, c).States["it"]; got.State != test.want {
				t.Errorf("got %+v, want %s", got, test.want)
			}
		})
	}
}

// Loki logs every query, and a long one many times over, so asking for the
// whole past every round once filled its disk.
func TestLokiIsAskedForThePastOnlyOnce(t *testing.T) {
	event := func(at time.Time, kind string) entry {
		return entry{at, "agent-hub", fmt.Sprintf(`{"kind":%q,"from":"gardener"}`, kind)}
	}
	log := []entry{event(time.Now().Add(-48*time.Hour), "connected")}
	var ranges []time.Duration
	broken := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		number := func(name string) int64 { n, _ := strconv.ParseInt(r.URL.Query().Get(name), 10, 64); return n }
		ranges = append(ranges, time.Duration(number("end")-number("start")))
		if broken {
			w.WriteHeader(500)
			return
		}
		values := [][]string{}
		for _, e := range log {
			if at := e.at.UnixNano(); at >= number("start") {
				values = append(values, []string{strconv.FormatInt(at, 10), e.text})
			}
		}
		json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"result": []any{map[string]any{"values": values}}}})
	}))
	defer server.Close()

	// Several agents, as each used to have a query of its own.
	c := newChecker(nodeWith(t, "checks: [{agent: gardener}, {agent: librarian}, {agent: cook}]"))
	c.Loki = Loki(server.URL)
	round := func(want State) {
		t.Helper()
		ranges = nil
		if got := health(t, c).States["it"].Checks[0]; got.State != want {
			t.Errorf("got %+v, want %s", got, want)
		}
		if len(ranges) != 1 {
			t.Errorf("asked %d times in a round, want once", len(ranges))
		}
	}
	broken = true
	round(Unknown)
	broken = false
	round(Up)
	if ranges[0] < 48*time.Hour {
		t.Errorf("first looked back %s, want far enough to see the agent", ranges[0])
	}
	round(Up)
	if ranges[0] > 10*time.Minute {
		t.Errorf("then looked back %s, want minutes", ranges[0])
	}
	log = append(log, event(time.Now().Add(-time.Minute), "disconnected")) // reached Loki late
	round(Down)
	broken = true
	round(Unknown)
	broken = false
	round(Down)
	log = append(log, event(time.Now(), "connected"))
	round(Up)
	log = append(log, entry{time.Now(), "agent-hub", "agent-hub listening on :8790"})
	round(Down)
}

func TestLokiIsLeftAloneWithNoAgents(t *testing.T) {
	c := newChecker(nodeWith(t, "containers: [films]"))
	loki, asked := fakeLoki(t)
	c.Loki = loki
	health(t, c)
	if asked.Load() != nil {
		t.Error("asked Loki, though no check needs it")
	}
}

func TestConnectionStates(t *testing.T) {
	answer := func(status int) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Location", "/elsewhere")
			w.WriteHeader(status)
		}
	}
	serve := func(status int) string {
		server := httptest.NewServer(answer(status))
		t.Cleanup(server.Close)
		return server.URL
	}
	secure := httptest.NewTLSServer(answer(200))
	defer secure.Close()
	stop := make(chan struct{})
	silent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-stop }))
	defer silent.Close()
	defer close(stop)

	fine, refusing := serve(200), gone(t)
	for name, test := range map[string]struct {
		check string
		want  State
	}{
		"http 200":                         {"http: " + fine, Up},
		"http redirect counts as answered": {"http: " + serve(302), Up},
		"http 404":                         {"http: " + serve(404), Down},
		"http 503":                         {"http: " + serve(503), Down},
		"http status that ok lists":        {"ok: [200, 401], http: " + serve(401), Up},
		"http status that ok leaves out":   {"ok: [204], http: " + fine, Down},
		"http refused":                     {"http: http://" + refusing, Down},
		"http silent":                      {"http: " + silent.URL, Down},
		"self-signed certificate":          {"http: " + secure.URL, Down},
		"self-signed certificate allowed":  {"insecure: true, http: " + secure.URL, Up},
		"tcp connects":                     {"tcp: " + strings.TrimPrefix(fine, "http://"), Up},
		"tcp refused":                      {"tcp: " + refusing, Down},
		"reach connects":                   {"reach: " + strings.TrimPrefix(fine, "http://"), Up},
		"reach refused":                    {"reach: " + refusing, Up},
		"reach gets no answer":             {"reach: 192.0.2.1:9", Down}, // reserved for documentation, so never there
	} {
		t.Run(name, func(t *testing.T) {
			c := newChecker(nodeWith(t, "checks: [{"+test.check+"}]"))
			if got := health(t, c).States["it"]; got.State != test.want {
				t.Errorf("got %+v, want %s", got, test.want)
			}
		})
	}
}

func TestABrokenNameServerIsNoEvidence(t *testing.T) {
	usual, nameServer := net.DefaultResolver, gone(t)
	defer func() { net.DefaultResolver = usual }()
	net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, "tcp", nameServer)
	}}
	c := newChecker(nodeWith(t, `checks: [{http: "http://films.example.com/"}, {tcp: "films.example.com:80"}, {reach: "films.example.com:80"}]`))
	for _, check := range health(t, c).States["it"].Checks {
		if check.State != Unknown {
			t.Errorf("got %+v, want unknown", check)
		}
	}
}

func TestNodeStateFromItsChecks(t *testing.T) {
	up := httptest.NewServer(http.NotFoundHandler())
	defer up.Close()
	good := "{reach: " + strings.TrimPrefix(up.URL, "http://") + "}"
	bad, unsure := "{tcp: "+gone(t)+"}", "{unit: x.service}" // with no Prometheus, a unit is unknown
	for name, test := range map[string]struct {
		fields string
		want   State
		checks int
	}{
		"down beats up and unknown": {"checks: [" + good + "," + unsure + "," + bad + "]", Down, 3},
		"up beats unknown":          {"checks: [" + unsure + "," + good + "]", Up, 2},
		"unknown alone":             {"checks: [" + unsure + "]", Unknown, 1},
		"no checks":                 {"about: nothing", Unknown, 0},
		"off beats everything":      {"off: On purpose., containers: [x], checks: [" + bad + "]", Off, 0},
	} {
		t.Run(name, func(t *testing.T) {
			got := health(t, newChecker(nodeWith(t, test.fields))).States["it"]
			if got.State != test.want || len(got.Checks) != test.checks || got.Checks == nil {
				t.Errorf("got %+v, want %s from %d checks", got, test.want, test.checks)
			}
		})
	}
}

func TestMachinesAreCheckedToo(t *testing.T) {
	c := newChecker(mustLoad(t, "machines: [{id: attic, name: Attic, checks: [{reach: "+gone(t)+"}]}, {id: shed, name: Shed}]", ""))
	h := health(t, c)
	if h.States["attic"].State != Up || h.States["shed"].State != Unknown {
		t.Errorf("got %+v, want attic up and shed unknown", h.States)
	}
}

func TestPrometheusIsAskedOncePerRound(t *testing.T) {
	c := newChecker(nodeWith(t, "containers: [a, b, c, d], checks: [{unit: x.service}, {unit: y.service}]"))
	var asked *atomic.Int32
	c.Prom, asked = fakePrometheus(t, series("attic", "a", "1"), series("attic", "x.service", "1"))
	health(t, c)
	if n := asked.Load(); n != 2 {
		t.Errorf("asked %d times, want once for containers and once for units", n)
	}
}

func TestHealthBeforeTheFirstRound(t *testing.T) {
	c := newChecker(mustLoad(t, `machines: [{id: attic, name: Attic}]
nodes:
  - {id: films, name: Films, on: attic, kind: service}
  - {id: recipes, name: Recipes, on: attic, kind: service, off: On purpose.}`, ""))
	h := getHealth(t, c)
	if h.At != "" || h.Every != 30 {
		t.Errorf("got at %q and every %d, want no time and 30", h.At, h.Every)
	}
	for id, want := range map[string]State{"attic": Unknown, "films": Unknown, "recipes": Off} {
		if h.States[id].State != want {
			t.Errorf("%s: got %+v, want %s", id, h.States[id], want)
		}
	}
	if at := health(t, c).At; at == "" {
		t.Error("a finished round has no time")
	}
}

func TestSlowRoundsNeverOverlap(t *testing.T) {
	var now, most, total atomic.Int32
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		most.Store(max(most.Load(), now.Add(1)))
		time.Sleep(30 * time.Millisecond)
		now.Add(-1)
		total.Add(1)
	}))
	defer slow.Close()
	c := newChecker(nodeWith(t, "checks: [{http: "+slow.URL+"}]"))
	c.Every = 5 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	c.Run(ctx)
	if most.Load() != 1 || total.Load() < 2 {
		t.Errorf("%d checks ran at once over %d rounds, want 1 at once over several", most.Load(), total.Load())
	}
}

func TestChecksAtOnceAreBounded(t *testing.T) {
	var now, most atomic.Int32
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := now.Add(1)
		for old := most.Load(); n > old && !most.CompareAndSwap(old, n); old = most.Load() {
		}
		time.Sleep(20 * time.Millisecond)
		now.Add(-1)
	}))
	defer slow.Close()
	checks := strings.TrimSuffix(strings.Repeat("{http: "+slow.URL+"},", 40), ",")
	if got := health(t, newChecker(nodeWith(t, "checks: ["+checks+"]"))).States["it"]; got.State != Up || len(got.Checks) != 40 {
		t.Errorf("got %s from %d checks, want up from 40", got.State, len(got.Checks))
	}
	if n := most.Load(); n < 2 || n > 8 {
		t.Errorf("%d checks ran at once, want several but at most 8", n)
	}
}

// A name server that never answers says nothing about the things it names.
func TestSilentNameServer(t *testing.T) {
	silent, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	before := net.DefaultResolver
	defer func() { net.DefaultResolver = before }()
	net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, "udp", silent.LocalAddr().String())
	}}
	for _, check := range []string{"http: http://photos.example/", "http: https://photos.example/", "tcp: photos.example:80"} {
		c := newChecker(nodeWith(t, "checks: [{"+check+"}]"))
		if got := health(t, c).States["it"]; got.State != Unknown {
			t.Errorf("%s: got %+v, want unknown", check, got)
		}
	}
}
