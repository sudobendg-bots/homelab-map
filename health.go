package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type State string

const (
	Up      State = "up"
	Down    State = "down"
	Unknown State = "unknown"
	Off     State = "off"
)

type Result struct {
	What   string `json:"what"`
	State  State  `json:"state"`
	Detail string `json:"detail"`
}

type Status struct {
	State  State    `json:"state"`
	Checks []Result `json:"checks"`
}

// Health is one finished round of checks, and is never changed after that.
type Health struct {
	At     string            `json:"at"`
	Every  int               `json:"every"`
	Map    string            `json:"map"` // the Version of the map it's about
	States map[string]Status `json:"states"`
}

type Checker struct {
	Map     *Map
	Prom    Prometheus
	Loki    Loki
	Hub     string
	Every   time.Duration
	Timeout time.Duration

	last atomic.Pointer[Health]
	hub  hubLog // only gather changes it, before a round's checks start
}

// atOnce is how many checks run side by side. Each https one costs a slow Pi
// core some time, so more would make the others look slow too.
const atOnce = 8

// Last gives the newest finished round. Before the first one ends, nothing is known.
func (c *Checker) Last() *Health {
	if h := c.last.Load(); h != nil {
		return h
	}
	return c.health("", nil)
}

// Run does a round now and then one per tick, until ctx ends. A round that
// overruns swallows the ticks it misses, so rounds never overlap.
func (c *Checker) Run(ctx context.Context) {
	ticker := time.NewTicker(c.Every)
	defer ticker.Stop()
	for ctx.Err() == nil {
		c.Round(ctx)
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
}

// job is one check to run, and the machine or node it's for.
type job struct {
	id, host  string
	container string // set for a container's check, instead of check
	check     Check
}

func (c *Checker) jobs() []job {
	var jobs []job
	for _, machine := range c.Map.Machines {
		for _, check := range machine.Checks {
			jobs = append(jobs, job{id: machine.ID, host: machine.ID, check: check})
		}
	}
	for _, node := range c.Map.Nodes {
		if node.Off != "" {
			continue
		}
		for _, container := range node.Containers {
			jobs = append(jobs, job{id: node.ID, host: node.On, container: container.Name})
		}
		for _, check := range node.Checks {
			jobs = append(jobs, job{id: node.ID, host: node.On, check: check})
		}
	}
	return jobs
}

// Round runs every check once and publishes the outcome.
func (c *Checker) Round(ctx context.Context) {
	jobs := c.jobs()
	facts := c.gather(ctx, slices.ContainsFunc(jobs, func(j job) bool { return j.check.Agent != "" }))
	results := make([]Result, len(jobs))
	slots := make(chan struct{}, atOnce)
	var wg sync.WaitGroup
	for i, j := range jobs {
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			ctx, cancel := context.WithTimeout(ctx, c.Timeout)
			defer cancel()
			results[i] = c.run(ctx, j, facts)
		})
	}
	wg.Wait()
	if ctx.Err() != nil {
		return // Shutting down cut the checks short, so their results mean nothing.
	}

	checks := map[string][]Result{}
	for i, j := range jobs {
		checks[j.id] = append(checks[j.id], results[i])
	}
	c.last.Store(c.health(time.Now().UTC().Format(time.RFC3339), checks))
}

func (c *Checker) health(at string, checks map[string][]Result) *Health {
	h := &Health{At: at, Every: int(c.Every.Seconds()), Map: c.Map.Version, States: map[string]Status{}}
	for _, machine := range c.Map.Machines {
		h.States[machine.ID] = Status{overall(checks[machine.ID]), orEmpty(checks[machine.ID])}
	}
	for _, node := range c.Map.Nodes {
		state := overall(checks[node.ID])
		if node.Off != "" {
			state = Off
		}
		h.States[node.ID] = Status{state, orEmpty(checks[node.ID])}
	}
	return h
}

func overall(results []Result) State {
	for _, state := range []State{Down, Up} {
		if slices.ContainsFunc(results, func(r Result) bool { return r.State == state }) {
			return state
		}
	}
	return Unknown
}

// evidence is what's fetched once at the start of a round: from Prometheus,
// by host and name. What the agent hub's log says is kept in Checker.hub.
type evidence struct {
	containers, units       map[string]map[string]bool
	containersErr, unitsErr error
	hubErr                  error
}

// gather asks once for the whole round, not once per check.
func (c *Checker) gather(ctx context.Context, agents bool) evidence {
	ctx, cancel := context.WithTimeout(ctx, c.Timeout)
	defer cancel()
	var e evidence
	var wg sync.WaitGroup
	wg.Go(func() { e.containers, e.containersErr = c.Prom.containers(ctx) })
	wg.Go(func() { e.units, e.unitsErr = c.Prom.units(ctx) })
	if agents {
		wg.Go(func() { e.hubErr = c.hub.update(ctx, c.Loki, c.Hub) })
	}
	wg.Wait()
	return e
}

func (c *Checker) run(ctx context.Context, j job, e evidence) Result {
	var what, detail string
	var state State
	switch {
	case j.container != "":
		what = "container " + j.container
		state, detail = e.container(j.host, j.container)
	case j.check.Unit != "":
		what = "unit " + j.check.Unit
		state, detail = e.unit(j.host, j.check.Unit)
	case j.check.Agent != "":
		what = "agent " + j.check.Agent
		state, detail = c.checkAgent(j.check.Agent, e)
	case j.check.HTTP != "":
		what = "http " + j.check.HTTP
		state, detail = checkHTTP(ctx, j.check)
	case j.check.TCP != "":
		what = "tcp " + j.check.TCP
		state, detail = checkTCP(ctx, j.check.TCP)
	case j.check.Reach != "":
		what = "reach " + j.check.Reach
		state, detail = checkReach(ctx, j.check.Reach)
	}
	return Result{what, state, detail}
}

func (e evidence) container(host, name string) (State, string) {
	switch {
	case e.containersErr != nil:
		return Unknown, "Prometheus: " + explain(e.containersErr)
	case e.containers[host] == nil:
		return Unknown, "Prometheus has no container names from " + host
	case e.containers[host][name]:
		return Up, "running"
	}
	return Down, "not running"
}

func (e evidence) unit(host, name string) (State, string) {
	if e.unitsErr != nil {
		return Unknown, "Prometheus: " + explain(e.unitsErr)
	}
	active, known := e.units[host][name]
	switch {
	case !known:
		return Unknown, "Prometheus doesn't know this unit"
	case active:
		return Up, "active"
	}
	return Down, "not active"
}

func (c *Checker) checkAgent(agent string, e evidence) (State, string) {
	connected, known := c.hub.connected(agent)
	switch {
	case e.hubErr != nil:
		return Unknown, "Loki: " + explain(e.hubErr)
	case !known:
		return Unknown, "never seen in the hub's log"
	case connected:
		return Up, "connected"
	}
	return Down, "disconnected"
}

func checkClient(insecure bool) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			// A fresh connection each time shows whether new visitors can get in.
			DisableKeepAlives:      true,
			MaxResponseHeaderBytes: 64 << 10,
			TLSClientConfig:        &tls.Config{InsecureSkipVerify: insecure},
			// Go carries on with a handshake after its request has given up, so a
			// server that never answers one would leak a connection every round.
			TLSHandshakeTimeout: 5 * time.Second,
		},
		// A redirect is an answer in itself, and following it could end up
		// checking some other service.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

var strictClient, insecureClient = checkClient(false), checkClient(true)

func checkHTTP(ctx context.Context, check Check) (State, string) {
	client := strictClient
	if check.Insecure {
		client = insecureClient
	}
	// A timeout looks the same whether the name server or the target was
	// silent, so keep track of which one it was waiting for.
	var lookingUp atomic.Bool
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		DNSStart: func(httptrace.DNSStartInfo) { lookingUp.Store(true) },
		DNSDone:  func(httptrace.DNSDoneInfo) { lookingUp.Store(false) },
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, check.HTTP, nil)
	if err != nil {
		return Unknown, err.Error()
	}
	req.Header.Set("User-Agent", "homelab-map")
	res, err := client.Do(req)
	if err != nil && ctx.Err() != nil && lookingUp.Load() {
		return Unknown, "couldn't look up " + req.URL.Hostname()
	}
	if err != nil {
		return blame(err), explain(err)
	}
	res.Body.Close()
	fine := res.StatusCode < 400
	if check.OK != nil {
		fine = slices.Contains(check.OK, res.StatusCode)
	}
	if fine {
		return Up, fmt.Sprintf("status %d", res.StatusCode)
	}
	return Down, fmt.Sprintf("status %d", res.StatusCode)
}

func checkTCP(ctx context.Context, address string) (State, string) {
	conn, err := new(net.Dialer).DialContext(ctx, "tcp", address)
	if err != nil {
		return blame(err), explain(err)
	}
	conn.Close()
	return Up, "connected"
}

func checkReach(ctx context.Context, address string) (State, string) {
	state, detail := checkTCP(ctx, address)
	if detail == refused {
		return Up, "answered, by refusing" // Only a running machine can refuse.
	}
	return state, detail
}

// blame decides what a failed connection says about its target. A resolver
// that doesn't answer says nothing about it, unlike one that says there's no
// such name.
func blame(err error) State {
	var dns *net.DNSError
	if errors.As(err, &dns) && !dns.IsNotFound {
		return Unknown
	}
	return Down
}

const refused = "connection refused"

// explain puts an error in few words, without the address it repeats.
func explain(err error) string {
	var dns *net.DNSError
	var timeout net.Error
	var request *url.Error
	switch {
	case errors.As(err, &dns):
		return "couldn't look up " + dns.Name
	case errors.Is(err, syscall.ECONNREFUSED):
		return refused
	case errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH):
		return "no route"
	case errors.As(err, &timeout) && timeout.Timeout():
		return "timed out"
	case errors.As(err, &request):
		return request.Err.Error()
	}
	return err.Error()
}
