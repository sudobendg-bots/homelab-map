package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	// maxAnswer bounds what is read from Prometheus or Loki, as the Pi has little memory.
	maxAnswer = 4 << 20
	// lookBack is the longest range Loki allows in one query by default.
	lookBack = 30 * 24 * time.Hour
)

var sourceClient = &http.Client{Transport: &http.Transport{
	MaxIdleConnsPerHost: 4,
	IdleConnTimeout:     90 * time.Second,
}}

// getJSON takes the context's deadline as its own.
func getJSON(ctx context.Context, address string, query url.Values, into any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address+"?"+query.Encode(), nil)
	if err != nil {
		return err
	}
	res, err := sourceClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("status %d", res.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(res.Body, maxAnswer)).Decode(into)
}

// Prometheus is the base address of a Prometheus server, or empty for none.
type Prometheus string

var errNotSet = errors.New("not set up")

// flags runs a query whose series have a host and a name, and says for each
// whether its value is 1. A host with no series at all is absent.
func (p Prometheus) flags(ctx context.Context, promql string) (map[string]map[string]bool, error) {
	if p == "" {
		return nil, errNotSet
	}
	var answer struct {
		Data struct {
			Result []struct {
				Metric struct{ Host, Name string }
				Value  [2]any // a time, then the value as a string
			}
		}
	}
	if err := getJSON(ctx, string(p)+"/api/v1/query", url.Values{"query": {promql}}, &answer); err != nil {
		return nil, err
	}
	hosts := map[string]map[string]bool{}
	for _, series := range answer.Data.Result {
		host := series.Metric.Host
		if hosts[host] == nil {
			hosts[host] = map[string]bool{}
		}
		hosts[host][series.Metric.Name] = series.Value[1] == "1"
	}
	return hosts, nil
}

// containers gives the running containers on each host.
func (p Prometheus) containers(ctx context.Context) (map[string]map[string]bool, error) {
	return p.flags(ctx, `group by (host, name) (container_last_seen{name!=""})`)
}

// units says whether each systemd unit on each host is active.
func (p Prometheus) units(ctx context.Context) (map[string]map[string]bool, error) {
	return p.flags(ctx, `node_systemd_unit_state{state="active"}`)
}

// Loki is the base address of a Loki server, or empty for none.
type Loki string

type LogLine struct {
	At        string `json:"at"`
	Container string `json:"container"`
	Text      string `json:"text"`

	nanoseconds int64
}

// newest gives the newest lines that match, oldest first.
func (l Loki) newest(ctx context.Context, logql string, limit int) ([]LogLine, error) {
	if l == "" {
		return nil, errNotSet
	}
	now := time.Now()
	var answer struct {
		Data struct {
			Result []struct {
				Stream struct{ Container string }
				Values [][2]string
			}
		}
	}
	err := getJSON(ctx, string(l)+"/loki/api/v1/query_range", url.Values{
		"query":     {logql},
		"limit":     {strconv.Itoa(limit)},
		"direction": {"backward"},
		"start":     {strconv.FormatInt(now.Add(-lookBack).UnixNano(), 10)},
		"end":       {strconv.FormatInt(now.UnixNano(), 10)},
	}, &answer)
	if err != nil {
		return nil, err
	}
	lines := []LogLine{}
	for _, r := range answer.Data.Result {
		for _, v := range r.Values {
			ns, err := strconv.ParseInt(v[0], 10, 64)
			if err != nil {
				return nil, err
			}
			at := time.Unix(0, ns).UTC().Format("2006-01-02T15:04:05.000Z07:00")
			lines = append(lines, LogLine{at, r.Stream.Container, v[1], ns})
		}
	}
	slices.SortStableFunc(lines, func(a, b LogLine) int {
		return cmp.Compare(a.nanoseconds, b.nanoseconds)
	})
	return lines, nil
}

// Two collectors can ship the same container's log. The stream label
// (stdout or stderr) is only on one of them, so asking for it avoids seeing
// every line twice.
const oneCollector = `stream=~".+"`

// containerLogs gives the newest 100 lines across the named containers.
// Loki cuts long lines short, which keeps the answer well inside maxAnswer.
func (l Loki) containerLogs(ctx context.Context, host string, names []string) ([]LogLine, error) {
	quoted := make([]string, len(names))
	for i, name := range names {
		quoted[i] = regexp.QuoteMeta(name)
	}
	logql := fmt.Sprintf(`{host=%s,container=~%s,%s} | line_format "{{ __line__ | trunc 4000 }}"`,
		strconv.Quote(host), strconv.Quote(strings.Join(quoted, "|")), oneCollector)
	return l.newest(ctx, logql, 100)
}

// hubStarted says when the hub last started, in nanoseconds, or 0 if its log
// doesn't say.
func (l Loki) hubStarted(ctx context.Context, hub string) (int64, error) {
	logql := fmt.Sprintf("{container=%s,%s} |~ `^\\S+ listening on `", strconv.Quote(hub), oneCollector)
	lines, err := l.newest(ctx, logql, 1)
	for _, line := range slices.Backward(lines) {
		// A message between agents can say this too, but its line is JSON.
		if !strings.HasPrefix(line.Text, "{") && strings.Contains(line.Text, " listening on ") {
			return line.nanoseconds, nil
		}
	}
	return 0, err
}

// agentConnected reads the agent's newest connected or disconnected event from
// the hub's log. known is false when there is none. A hub that stops doesn't
// log its agents leaving, so nobody from before hubStarted is still connected.
func (l Loki) agentConnected(ctx context.Context, hub, agent string, hubStarted int64) (connected, known bool, err error) {
	// The first filter is cheap and spares Loki from parsing every line. The
	// parsed fields decide, as a message between agents could contain anything.
	logql := fmt.Sprintf(`{container=%s,%s} |= "connected" | json event_kind="kind", event_from="from" | event_kind=~"connected|disconnected" | event_from=%s`,
		strconv.Quote(hub), oneCollector, strconv.Quote(agent))
	lines, err := l.newest(ctx, logql, 1)
	if err != nil {
		return false, false, err
	}
	for _, line := range slices.Backward(lines) {
		var event struct{ Kind, From string }
		if json.Unmarshal([]byte(line.Text), &event) != nil || event.From != agent {
			continue
		}
		switch event.Kind {
		case "connected":
			return line.nanoseconds >= hubStarted, true, nil
		case "disconnected":
			return false, true, nil
		}
	}
	return false, false, nil
}
