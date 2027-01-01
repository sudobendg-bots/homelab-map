package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// load writes both files and loads them. Empty facts mean no facts file.
func load(t *testing.T, topology, facts string) (*Map, error) {
	t.Helper()
	dir := t.TempDir()
	topologyFile, factsFile := filepath.Join(dir, "topology.yml"), ""
	write := func(path, content string) {
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(topologyFile, topology)
	if facts != "" {
		factsFile = filepath.Join(dir, "facts.json")
		write(factsFile, facts)
	}
	return loadMap(topologyFile, factsFile)
}

func mustLoad(t *testing.T, topology, facts string) *Map {
	t.Helper()
	m, err := load(t, topology, facts)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestProblemsAreReported(t *testing.T) {
	const start = "machines: [{id: attic, name: Attic}, {id: shed, name: Shed}]\nnodes:\n"
	const films = "  - {id: films, name: Films, on: attic, kind: service, containers: [films]}\n"
	const filmsFact = `{"containers": [{"name": "films", "machine": "attic"}]}`
	node := func(more string) string {
		return start + "  - {id: a, name: A, on: attic, kind: service, " + more + "}\n"
	}
	for name, test := range map[string]struct{ topology, facts, want string }{
		"unknown field":               {node("knid: x"), "", "knid"},
		"id used by machine and node": {start + "  - {id: shed, name: S, on: attic, kind: service}\n", "", `"shed" is used more than once`},
		"id used by two nodes":        {start + films + "  - {id: films, name: F, on: shed, kind: service}\n", "", `"films" is used more than once`},
		"reserved id":                 {start + "  - {id: outside, name: O, on: attic, kind: service}\n", "", "reserved"},
		"no id":                       {start + "  - {name: Lost, on: attic, kind: service}\n", "", `"Lost" has no id`},
		"no name":                     {start + "  - {id: a, on: attic, kind: service}\n", "", `"a" has no name`},
		"on an unknown machine":       {start + "  - {id: a, name: A, on: cellar, kind: service}\n", "", `"cellar"`},
		"unknown node kind":           {start + "  - {id: a, name: A, on: attic, kind: robot}\n", "", `"robot"`},
		"link to nothing":             {start + films + "links: [{from: films, to: nowhere, kind: talks}]\n", "", `"nowhere"`},
		"unknown link kind":           {start + films + "links: [{from: films, to: shed, kind: likes}]\n", "", `"likes"`},
		"open runs a script":          {node(`open: "javascript:alert(1)"`), "", "open must be"},
		"open without a scheme":       {node("open: 192.0.2.1/x"), "", "open must be"},
		"check with no type":          {node("checks: [{ok: [200]}]"), "", "exactly one"},
		"check with two types":        {node(`checks: [{tcp: "a:1", unit: x.service}]`), "", "exactly one"},
		"ok on a tcp check":           {node(`checks: [{tcp: "a:1", ok: [200]}]`), "", "only go with an http check"},
		"http check on a file":        {node(`checks: [{http: "file:///etc/passwd"}]`), "", "http or https"},
		"tcp check with no port":      {node("checks: [{tcp: 192.0.2.1}]"), "", "host:port"},
		"a port that isn't one":       {"machines: [{id: m, name: M, checks: [{reach: 'h:'}]}]", "", "host:port"},
		"an http port that isn't one": {"machines: [{id: m, name: M, checks: [{http: 'http://h:99999/'}]}]", "", "http or https"},
		"a second document":           {"machines: []\n---\nnodez: []", "", "---"},
		"machine with a bad check":    {"machines: [{id: m, name: M, checks: [{reach: nope}]}]", "", "host:port"},
		"unit check outside":          {start + "  - {id: a, name: A, on: outside, kind: outside, checks: [{unit: x.service}]}\n", "", "unit check"},
		"containers outside":          {start + "  - {id: a, name: A, on: outside, kind: outside, containers: [x]}\n", "", "can't have containers"},
		"container claimed twice":     {start + films + "  - {id: b, name: B, on: attic, kind: service, containers: [films]}\n", "", `claimed by both "films" and "b"`},
		"claim missing from facts":    {node("containers: [gone]"), filmsFact, `"gone"`},
		"same name, other machine":    {start + "  - {id: a, name: A, on: shed, kind: service, containers: [films]}\n", filmsFact, `"films" on "shed"`},
		"fact on an unknown machine":  {start, `{"containers": [{"name": "x", "machine": "cellar"}]}`, `"cellar"`},
		"fact listed twice":           {start, `{"containers": [{"name": "x", "machine": "attic"}, {"name": "x", "machine": "attic"}]}`, "twice"},
		"fact with no name":           {start, `{"containers": [{"machine": "attic"}]}`, "no name"},
		"facts that aren't JSON":      {start, `containers:`, "facts.json"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := load(t, test.topology, test.facts)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Errorf("got %v, want a problem that mentions %s", err, test.want)
			}
		})
	}
}

func TestEveryProblemIsReportedAtOnce(t *testing.T) {
	_, err := load(t, `nodes:
  - {id: a, name: A, on: cellar, kind: service}
  - {id: b, name: B, on: outside, kind: robot}`, "")
	if err == nil || !strings.Contains(err.Error(), "cellar") || !strings.Contains(err.Error(), "robot") {
		t.Errorf("got %v, want both problems", err)
	}
}
