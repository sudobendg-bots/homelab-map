# Design

One Go program serves a page that shows a homelab: machines, what runs on each, how things connect, and whether they're healthy. It reads two files at startup, checks health on a timer, and keeps nothing.

It runs on a 32-bit Raspberry Pi 2 with 1 GB of memory, so it's a static binary with one dependency (a YAML parser), and the page has no build step or library.

## Files

| File | Owns |
| ---- | ---- |
| `topology.go` | The two input files: types, parsing, validation, and merging them into a `Map` |
| `health.go` | Running checks and the rules that turn results into a state |
| `sources.go` | Talking to Prometheus and Loki |
| `server.go` | HTTP routes |
| `main.go` | Settings, startup, shutdown, `-healthcheck` and `-validate` |
| `web/` | `index.html`, `style.css`, `app.js`, embedded in the binary |

## Input 1: the topology, written by a person

`TOPOLOGY_FILE`, YAML. Unknown fields are errors, so a typo can't hide.

```yaml
title: My homelab
machines:
  - id: atlas
    name: Atlas
    address: 192.0.2.10        # shown, and used by nothing else
    about: Small desktop. Runs nearly everything.
    checks:
      - reach: 192.0.2.10:9001 # up if it connects OR refuses; down on a timeout
nodes:
  - id: photos
    name: Photos
    on: atlas                      # a machine's id, or "outside"
    kind: service                 # service | agent | outside
    group: Media                  # heading inside the machine
    about: Photos.
    open: http://192.0.2.10:2283/   # optional link to its page
    containers: [photos_server, photos_postgres]   # names from the facts file
    checks:
      - http: http://192.0.2.10:2283/api/server/ping
        ok: [200]                 # optional; default is any status below 400
        insecure: true            # optional; accept a self-signed certificate
      - tcp: 192.0.2.10:27017
      - unit: cloudflared.service # systemd unit, from Prometheus' node exporter
      - agent: pa                 # connected to the agent hub, from its log in Loki
    off: Stopped since May.       # optional: off on purpose, and why. Never checked.
links:
  - from: photos
    to: gluetun
    kind: relies                  # relies | talks | public
    about: Sends its traffic through the VPN.
```

Link kinds:

- `relies`: `from` stops working, wholly or partly, without `to`.
- `talks`: `from` contacts `to` on purpose, but manages without it.
- `public`: a way in from outside. `from` is the outer end, so following the links from an outside node gives the path in.

## Input 2: the facts, generated from compose files

`FACTS_FILE`, JSON. What each container publishes, joins and stores.

```json
{"containers": [
  {"name": "photos_server", "machine": "atlas", "source": "atlas/photos/compose.yml",
   "image": "example.com/photos-server:release",
   "ports": ["2283"], "networks": ["photos_default"], "storage": ["/srv/photos"]}
]}
```

A container is identified by machine and name together, as `portainer_agent` runs on three machines. A container that no node claims becomes a node of its own (`kind: service`, `group: "Not described yet"`, id `container:<machine>/<name>`), so nothing running can be missing from the map. A node that claims a container missing from the facts is an error.

## States

```
up       something checked it and it's fine
down     something checked it and it isn't
unknown  nothing could tell
off      off on purpose
```

One check gives `up`, `down` or `unknown`. A node with containers also gets one check per container. The node's state is:

1. `off` if it's marked off.
2. `down` if any check is down.
3. `up` if any check is up.
4. `unknown` otherwise.

A check is `down` only on evidence. If the source of the evidence is missing (Prometheus unreachable, no data from that machine), it's `unknown`:

- **container**: the names in `container_last_seen{name!=""}`, by the `host` label. No named containers at all for that host: `unknown`. Some, but not this one: `down`.
- **unit**: `node_systemd_unit_state{state="active"}`, by `host` and `name`. The series is missing: `unknown`. Otherwise 1 is up and 0 is down.
- **agent**: read from Loki once per round for all agents, going back 30 days the first time and a few minutes after that, as Loki logs every query. The newest `connected` or `disconnected` event for that agent in the hub's log. None: `unknown`. A hub that stops doesn't log its agents leaving, so an agent that hasn't connected since the hub last started (`... listening on ...` in its log) is `down`.
- **http, tcp**: a refusal, timeout or unexpected status is `down`. A name server that doesn't answer is `unknown`, as that says nothing about the target.

The `host` label is the machine's `id`. Outside nodes with no checks are `unknown`, and the page shows them without a state.

## API

All read-only. Only `GET`.

`GET /api/map`:

```json
{"version": "3f9a1c0b2d4e", "title": "My homelab",
 "machines": [{"id": "atlas", "name": "Atlas", "address": "192.0.2.10", "about": "..."}],
 "nodes": [{"id": "photos", "name": "Photos", "on": "atlas", "kind": "service", "group": "Media",
            "about": "...", "open": "http://...", "off": "",
            "containers": [{"name": "photos_server", "image": "...", "ports": [], "networks": [], "storage": []}]}],
 "links": [{"from": "a", "to": "b", "kind": "relies", "about": "..."}]}
```

`GET /api/health` answers at once from the last round of checks. `at` is empty before the first round ends:

```json
{"at": "2026-12-30T12:00:00Z", "every": 30, "map": "3f9a1c0b2d4e",
 "states": {"photos": {"state": "down", "checks": [
    {"what": "container photos_server", "state": "down", "detail": "not running"}]}}}
```

`map` is the `version` of the map it's about. When it isn't the one the page has, the server has restarted with another map, and the page fetches it again.

`states` has an entry for every machine and node, by id. Ids are unique across both.

`GET /api/logs?node=photos` gives the node's newest lines from Loki, up to 100, oldest first:

```json
{"lines": [{"at": "2026-12-30T12:00:00.123Z", "container": "photos_server", "text": "..."}]}
```

An unknown node is a 404. A node with no containers gives no lines. Loki being unreachable is a 502 with `{"error": "..."}`.

`GET /healthz` gives `ok`. `/` and the assets come from `web/`.

## Settings

| Variable | Default | |
| -------- | ------- | - |
| `TOPOLOGY_FILE` | `/etc/homelab-map/topology.yml` | |
| `FACTS_FILE` | `/etc/homelab-map/facts.json` | Optional: without it, no container details |
| `PROMETHEUS_URL` | none | Without it, container and unit checks are `unknown` |
| `LOKI_URL` | none | Without it, agent checks are `unknown` and there are no logs |
| `HUB_CONTAINER` | `agent-hub` | Whose log has the agents' events |
| `LISTEN` | `:3002` | |
| `CHECK_EVERY` | `30s` | |

## Security

There's no login, so it's for a trusted network. It never takes an address, query or name from a request except a node id, which must be one in the topology. Log lines are untrusted text: the page only ever sets them with `textContent`, and a strict Content-Security-Policy with no inline script backs that up.
