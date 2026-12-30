package main

import (
	"context"
	"embed"
	"encoding/json"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"time"
)

//go:embed web
var web embed.FS

const policy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
	"connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const (
	logQueriesAtOnce = 2
	logTimeout       = 10 * time.Second
)

func newHandler(checker *Checker) http.Handler {
	// The image has no mime.types file, and Go doesn't know this one itself.
	mime.AddExtensionType(".webmanifest", "application/manifest+json")

	nodes := map[string]Node{}
	for _, node := range checker.Map.Nodes {
		nodes[node.ID] = node
	}
	logSlots := make(chan struct{}, logQueriesAtOnce)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/map", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, checker.Map)
	})
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, checker.Last())
	})
	mux.HandleFunc("GET /api/logs", func(w http.ResponseWriter, r *http.Request) {
		node, found := nodes[r.URL.Query().Get("node")]
		if !found {
			writeError(w, http.StatusNotFound, "there's no such node")
			return
		}
		if checker.Loki == "" || len(node.Containers) == 0 {
			writeJSON(w, http.StatusOK, map[string]any{"lines": []LogLine{}})
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), logTimeout)
		defer cancel()
		select {
		case logSlots <- struct{}{}:
		case <-ctx.Done():
			writeError(w, http.StatusServiceUnavailable, "too many people are reading logs, try again")
			return
		}
		names := make([]string, len(node.Containers))
		for i, container := range node.Containers {
			names[i] = container.Name
		}
		lines, err := checker.Loki.containerLogs(ctx, node.On, names)
		<-logSlots // Before answering, so a slow reader can't keep others waiting.
		if err != nil {
			log.Printf("logs for %s: %v", node.ID, err)
			writeError(w, http.StatusBadGateway, "Loki: "+explain(err))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"lines": lines})
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("ok\n"))
	})
	files, err := fs.Sub(web, "web")
	if err != nil {
		panic(err) // Only a broken build can get here.
	}
	mux.Handle("GET /", http.FileServerFS(files))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header := w.Header()
		header.Set("Content-Security-Policy", policy)
		header.Set("X-Content-Type-Options", "nosniff")
		header.Set("Referrer-Policy", "no-referrer")
		// Embedded files have no date, so a cached page would outlive an update.
		header.Set("Cache-Control", "no-store")
		mux.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}
