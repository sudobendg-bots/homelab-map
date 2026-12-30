# homelab-map

An interactive map of a homelab: which machines there are, what runs on each, how things connect, and what's healthy. It saves you from reading compose files to find out.

You describe your homelab in one YAML file. A second file, generated from your compose files, adds each container's image, ports, networks and storage. The map then checks everything on a timer, using Prometheus, Loki and its own requests, and shows each thing as up, down, off on purpose or unknown.

It's one static binary with nothing to store, small enough for a 32-bit Raspberry Pi 2. [DESIGN.md](DESIGN.md) has the rules for states and the API.

**There is no login.** Anyone who can open the page can see your homelab's layout and the recent logs of every container on the map. Keep it on a network you trust.

## Run it

```yaml
name: homelab-map
services:
  homelab-map:
    image: ghcr.io/sudobendg-bots/homelab-map:1.0.0 # use the newest release
    restart: unless-stopped
    ports:
      - "3002:3002"
    environment:
      PROMETHEUS_URL: http://192.0.2.10:9090
      LOKI_URL: http://192.0.2.10:3100
    volumes:
      - /srv/homelab-map:/etc/homelab-map:ro
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
```

Put `topology.yml` and `facts.json` in `/srv/homelab-map`. The program runs as user 65532, so both must be readable by everyone. It reads them once, so restart it after a change.

Images are published for linux/amd64 and linux/arm/v7, tagged with a version only. The image checks its own health with `homelab-map -healthcheck`.

To try the invented example without Docker, with Go installed:

```sh
TOPOLOGY_FILE=testdata/topology.yml FACTS_FILE=testdata/facts.json LISTEN=127.0.0.1:3002 go run .
```

Its addresses don't exist, so most of it shows as down or unknown.

## Settings

All of them are environment variables.

| Variable | Default | What it does |
| -------- | ------- | ------------ |
| `TOPOLOGY_FILE` | `/etc/homelab-map/topology.yml` | The file you write. Required. |
| `FACTS_FILE` | `/etc/homelab-map/facts.json` | The generated file. If you don't set this and the default file doesn't exist, the map has no container details. If you set it, the file must exist. |
| `PROMETHEUS_URL` | none | Without it, container and unit checks are unknown. |
| `LOKI_URL` | none | Without it, agent checks are unknown and there are no logs. |
| `HUB_CONTAINER` | `agent-hub` | The container whose log has the agents' events. |
| `LISTEN` | `:3002` | The address and port to listen on. `-healthcheck` asks `127.0.0.1` on this port, so it needs an address that includes loopback. |
| `CHECK_EVERY` | `30s` | The time between rounds of checks, at least `1s`. |

## The topology file

[testdata/topology.yml](testdata/topology.yml) is a full example. An unknown field is an error, so a typo can't go unnoticed.

```yaml
title: My homelab
machines:
  - id: attic
    name: Attic
    address: 192.0.2.10             # only shown
    about: Old desktop. Runs nearly everything.
    checks:
      - reach: 192.0.2.10:22
nodes:
  - id: photos
    name: Photos
    on: attic                       # a machine's id, or outside
    kind: service                   # service, agent or outside
    group: Media                    # a heading inside the machine
    about: Everyone's photos.
    open: http://192.0.2.10:2283/   # http or https only
    containers: [photos_server, photos_database]
    checks:
      - http: http://192.0.2.10:2283/ping
        ok: [200]
  - id: recipes
    name: Recipes
    on: attic
    kind: service
    off: Stopped since spring.      # off on purpose, and why; never checked
links:
  - from: photos
    to: attic
    kind: talks                     # relies, talks or public
    about: Backs up to its disk.
```

Ids are unique across machines and nodes. A container belongs to at most one node.

### Checks

Each container a node lists is checked by itself. Add others under `checks`, each with exactly one of these:

| Check | Up | Down | Unknown |
| ----- | -- | ---- | ------- |
| `http: <address>` | Any status below 400, or one listed in `ok`. Redirects aren't followed. | Any other status, a refusal or a timeout | The name server didn't answer |
| `tcp: <host:port>` | It connects | A refusal or a timeout | The name server didn't answer |
| `reach: <host:port>` | It connects or refuses, as both take a running machine | A timeout or no route | The name server didn't answer |
| `unit: <name>` | The systemd unit is active | It isn't | Prometheus doesn't answer or doesn't know the unit |
| `agent: <name>` | Its newest event in the hub's log is `connected` | It's `disconnected` | Loki doesn't answer, or has no event from the last 30 days |

`insecure: true` makes an `http` check accept a self-signed certificate. Every check gets 5 seconds.

For `reach`, pick a port that's open, or one you know the machine refuses. A firewall that drops packets looks the same as a machine that's off.

### Link kinds

- `relies`: `from` stops working, wholly or partly, without `to`.
- `talks`: `from` contacts `to` on purpose, but manages without it.
- `public`: a way in from outside. `from` is the outer end.

## The facts file

[testdata/facts.json](testdata/facts.json) is a full example. How you generate it is up to you: write a script that reads your compose files and prints this shape.

```json
{"containers": [
  {"name": "photos_server", "machine": "attic", "source": "attic/photos/compose.yml",
   "image": "registry.example.com/photos:2.4.1",
   "ports": ["2283"], "networks": ["photos_default"], "storage": ["/srv/photos"]}
]}
```

`name` and `machine` are required, and `machine` is a machine's id from the topology. A container that no node lists still appears on the map, under "Not described yet". A node that lists a container missing from this file is an error.

Check both files before you deploy them:

```sh
homelab-map -validate
```

It uses the same `TOPOLOGY_FILE` and `FACTS_FILE`, prints every problem it finds and exits with 1 if there are any.

## What it needs from Prometheus and Loki

In both, a `host` label must match the machine's id.

- **Containers:** cAdvisor's `container_last_seen`, with the container's name in `name`. If a machine has no named containers at all, its containers are unknown, not down.
- **Units:** node exporter's `node_systemd_unit_state`, from its systemd collector.
- **Logs:** streams labelled `host`, `container` and `stream`. Lines without a `stream` label are ignored, so a second collector that ships the same logs doesn't double them. The page gets a node's newest 100 lines from the last 30 days, each cut at 4,000 characters.
- **Agents:** JSON lines in the hub's log, such as `{"kind":"connected","from":"gardener"}`.

## Develop

```sh
go test ./...
go vet ./...
gofmt -l .
```

Pushing a tag such as `v1.2.0` runs the tests, then builds and publishes `ghcr.io/sudobendg-bots/homelab-map:1.2.0`.
