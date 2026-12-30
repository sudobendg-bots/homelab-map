// Command homelab-map serves an interactive map of a homelab. DESIGN.md has the whole picture.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

type settings struct {
	topologyFile, factsFile string
	prometheus              Prometheus
	loki                    Loki
	hub, listen             string
	every                   time.Duration
}

func readSettings(env func(string) string) (settings, error) {
	or := func(name, fallback string) string {
		if value := env(name); value != "" {
			return value
		}
		return fallback
	}
	s := settings{
		topologyFile: or("TOPOLOGY_FILE", "/etc/homelab-map/topology.yml"),
		factsFile:    env("FACTS_FILE"),
		prometheus:   Prometheus(strings.TrimRight(env("PROMETHEUS_URL"), "/")),
		loki:         Loki(strings.TrimRight(env("LOKI_URL"), "/")),
		hub:          or("HUB_CONTAINER", "agent-hub"),
		listen:       or("LISTEN", ":3002"),
	}
	if s.factsFile == "" {
		// Facts are optional only where nobody asked for them: a FACTS_FILE
		// that doesn't exist is a mistake, and loadMap reports it.
		const usual = "/etc/homelab-map/facts.json"
		if _, err := os.Stat(usual); err == nil {
			s.factsFile = usual
		}
	}
	for name, value := range map[string]string{"PROMETHEUS_URL": string(s.prometheus), "LOKI_URL": string(s.loki)} {
		if value != "" && !isWebURL(value) {
			return s, fmt.Errorf("%s must be an http or https address, not %q", name, value)
		}
	}
	every, err := time.ParseDuration(or("CHECK_EVERY", "30s"))
	if err != nil || every < time.Second {
		return s, fmt.Errorf("CHECK_EVERY must be a time of at least 1s, such as 30s, not %q", env("CHECK_EVERY"))
	}
	s.every = every
	return s, nil
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Getenv, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, env func(string) string, out io.Writer) error {
	flags := flag.NewFlagSet("homelab-map", flag.ContinueOnError)
	healthcheck := flags.Bool("healthcheck", false, "ask the running server whether it's fine, and exit")
	validate := flags.Bool("validate", false, "check the topology and facts files, and exit")
	if err := flags.Parse(args); err != nil {
		return err
	}
	s, err := readSettings(env)
	if err != nil {
		return err
	}
	if *healthcheck {
		return askHealthz(ctx, s.listen)
	}
	m, err := loadMap(s.topologyFile, s.factsFile)
	if err != nil {
		return err
	}
	if *validate {
		fmt.Fprintf(out, "Fine: %d machines, %d nodes and %d links.\n", len(m.Machines), len(m.Nodes), len(m.Links))
		return nil
	}
	return serve(ctx, s, m)
}

func askHealthz(ctx context.Context, listen string) error {
	_, port, err := net.SplitHostPort(listen)
	if err != nil {
		return fmt.Errorf("LISTEN: %w", err)
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	state, detail := checkHTTP(ctx, Check{HTTP: "http://127.0.0.1:" + port + "/healthz", OK: []int{http.StatusOK}})
	if state != Up {
		return errors.New(detail)
	}
	return nil
}

func serve(ctx context.Context, s settings, m *Map) error {
	checker := &Checker{Map: m, Prom: s.prometheus, Loki: s.loki, Hub: s.hub, Every: s.every, Timeout: 5 * time.Second}
	server := &http.Server{
		Handler:           newHandler(checker),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       time.Minute,
		MaxHeaderBytes:    16 << 10,
	}
	listener, err := net.Listen("tcp", s.listen)
	if err != nil {
		return err
	}
	log.Printf("listening on %s", listener.Addr())
	go checker.Run(ctx)
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()
	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return server.Shutdown(ctx)
}
