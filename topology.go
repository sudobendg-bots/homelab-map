package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"slices"
	"strconv"

	"go.yaml.in/yaml/v3"
)

// outside is where a node lives when it isn't on any machine.
const outside = "outside"

// Map is what GET /api/map serves. Fields tagged `json:"-"` stay on the server.
type Map struct {
	// Version changes whenever anything else here does. Health repeats it, so an
	// open page notices that the server has restarted with another map.
	Version  string    `yaml:"-" json:"version"`
	Title    string    `yaml:"title" json:"title"`
	Machines []Machine `yaml:"machines" json:"machines"`
	Nodes    []Node    `yaml:"nodes" json:"nodes"`
	Links    []Link    `yaml:"links" json:"links"`
}

type Machine struct {
	ID      string  `yaml:"id" json:"id"`
	Name    string  `yaml:"name" json:"name"`
	Address string  `yaml:"address" json:"address"`
	About   string  `yaml:"about" json:"about"`
	Checks  []Check `yaml:"checks" json:"-"`
}

type Node struct {
	ID         string      `yaml:"id" json:"id"`
	Name       string      `yaml:"name" json:"name"`
	On         string      `yaml:"on" json:"on"`
	Kind       string      `yaml:"kind" json:"kind"`
	Group      string      `yaml:"group" json:"group"`
	About      string      `yaml:"about" json:"about"`
	Open       string      `yaml:"open" json:"open"`
	Off        string      `yaml:"off" json:"off"`
	Containers []Container `yaml:"containers" json:"containers"`
	Checks     []Check     `yaml:"checks" json:"-"`
}

type Link struct {
	From  string `yaml:"from" json:"from"`
	To    string `yaml:"to" json:"to"`
	Kind  string `yaml:"kind" json:"kind"`
	About string `yaml:"about" json:"about"`
}

// Check has exactly one of its first five fields set.
type Check struct {
	HTTP  string `yaml:"http"`
	TCP   string `yaml:"tcp"`
	Reach string `yaml:"reach"`
	Unit  string `yaml:"unit"`
	Agent string `yaml:"agent"`

	OK       []int `yaml:"ok"`
	Insecure bool  `yaml:"insecure"`
}

type Container struct {
	Name     string   `json:"name"`
	Image    string   `json:"image"`
	Ports    []string `json:"ports"`
	Networks []string `json:"networks"`
	Storage  []string `json:"storage"`
}

// UnmarshalYAML reads the bare name the topology gives. The rest comes from the facts.
func (c *Container) UnmarshalYAML(value *yaml.Node) error {
	return value.Decode(&c.Name)
}

type fact struct {
	Machine string `json:"machine"`
	Container
}

// containerKey identifies a container. A name alone won't do, as the same
// name can run on several machines.
type containerKey struct{ machine, name string }

// loadMap reads both files. An empty factsFile means there are no facts, and
// then a node's containers have names and nothing else.
func loadMap(topologyFile, factsFile string) (*Map, error) {
	raw, err := os.ReadFile(topologyFile)
	if err != nil {
		return nil, err
	}
	var m Map
	decoder := yaml.NewDecoder(bytes.NewReader(raw))
	decoder.KnownFields(true)
	if err := decoder.Decode(&m); err != nil {
		return nil, fmt.Errorf("%s: %w", topologyFile, err)
	}
	if decoder.Decode(new(any)) != io.EOF {
		return nil, fmt.Errorf("%s: there's more after a --- line, which would be ignored", topologyFile)
	}
	found := m.validate()

	if factsFile != "" {
		raw, err := os.ReadFile(factsFile)
		if err != nil {
			return nil, errors.Join(append(found, err)...)
		}
		var facts struct {
			Containers []fact `json:"containers"`
		}
		if err := json.Unmarshal(raw, &facts); err != nil {
			return nil, errors.Join(append(found, fmt.Errorf("%s: %w", factsFile, err))...)
		}
		found = append(found, m.addFacts(facts.Containers)...)
	}
	if len(found) > 0 {
		return nil, errors.Join(found...)
	}
	m.fillLists()
	contents, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	m.Version = fmt.Sprintf("%x", sha256.Sum256(contents))[:12]
	return &m, nil
}

// problems collects everything wrong with the files, so one run shows it all.
type problems []error

func (p *problems) add(format string, args ...any) {
	*p = append(*p, fmt.Errorf(format, args...))
}

func (m *Map) validate() problems {
	var found problems

	ids := map[string]bool{}
	useID := func(what, id, name string) {
		switch {
		case id == "":
			found.add("%s %q has no id", what, name)
		case id == outside:
			found.add("%s: the id %q is reserved", what, outside)
		case ids[id]:
			found.add("the id %q is used more than once", id)
		}
		if name == "" {
			found.add("%s %q has no name", what, id)
		}
		ids[id] = true
	}

	machines := map[string]bool{}
	for _, machine := range m.Machines {
		useID("machine", machine.ID, machine.Name)
		machines[machine.ID] = true
		for _, check := range machine.Checks {
			if err := check.validate(); err != nil {
				found.add("machine %q: %w", machine.ID, err)
			}
		}
	}

	claimedBy := map[containerKey]string{}
	for _, node := range m.Nodes {
		useID("node", node.ID, node.Name)
		if node.On != outside && !machines[node.On] {
			found.add("node %q is on %q, which isn't a machine", node.ID, node.On)
		}
		if !slices.Contains([]string{"service", "agent", "outside"}, node.Kind) {
			found.add("node %q has an unknown kind, %q", node.ID, node.Kind)
		}
		if node.Open != "" && !isWebURL(node.Open) {
			found.add("node %q: open must be an http or https address, not %q", node.ID, node.Open)
		}
		if node.On == outside && len(node.Containers) > 0 {
			found.add("node %q is outside, so it can't have containers", node.ID)
		}
		for _, container := range node.Containers {
			key := containerKey{node.On, container.Name}
			if owner, taken := claimedBy[key]; taken {
				found.add("container %q on %q is claimed by both %q and %q", key.name, key.machine, owner, node.ID)
			}
			claimedBy[key] = node.ID
		}
		for _, check := range node.Checks {
			if err := check.validate(); err != nil {
				found.add("node %q: %w", node.ID, err)
			}
			if check.Unit != "" && node.On == outside {
				found.add("node %q is outside, so it can't have a unit check", node.ID)
			}
		}
	}

	for _, link := range m.Links {
		for _, end := range []string{link.From, link.To} {
			if !ids[end] {
				found.add("the link from %q to %q names %q, which isn't a node or machine", link.From, link.To, end)
			}
		}
		if !slices.Contains([]string{"relies", "talks", "public"}, link.Kind) {
			found.add("the link from %q to %q has an unknown kind, %q", link.From, link.To, link.Kind)
		}
	}
	return found
}

func (c Check) validate() error {
	types := 0
	for _, target := range []string{c.HTTP, c.TCP, c.Reach, c.Unit, c.Agent} {
		if target != "" {
			types++
		}
	}
	if types != 1 {
		return fmt.Errorf("a check needs exactly one of http, tcp, reach, unit and agent, not %d", types)
	}
	if c.HTTP == "" && (c.OK != nil || c.Insecure) {
		return errors.New("ok and insecure only go with an http check")
	}
	if c.HTTP != "" && !isWebURL(c.HTTP) {
		return fmt.Errorf("%q isn't an http or https address", c.HTTP)
	}
	if address := c.TCP + c.Reach; address != "" {
		if _, port, err := net.SplitHostPort(address); err != nil || !isPort(port) {
			return fmt.Errorf("%q isn't host:port", address)
		}
	}
	return nil
}

func isWebURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" &&
		(u.Port() == "" || isPort(u.Port()))
}

func isPort(s string) bool {
	n, err := strconv.ParseUint(s, 10, 16)
	return err == nil && n > 0
}

// addFacts fills in the containers that nodes claim, and gives every other
// container a node of its own so nothing running can be missing from the map.
func (m *Map) addFacts(facts []fact) problems {
	var found problems

	byKey := map[containerKey]Container{}
	for _, f := range facts {
		if f.Name == "" {
			found.add("the facts have a container with no name, on %q", f.Machine)
		}
		key := containerKey{f.Machine, f.Name}
		if _, taken := byKey[key]; taken {
			found.add("the facts list container %q on %q twice", f.Name, f.Machine)
		}
		byKey[key] = f.Container
	}

	claimed := map[containerKey]bool{}
	for _, node := range m.Nodes {
		for i, container := range node.Containers {
			key := containerKey{node.On, container.Name}
			details, known := byKey[key]
			if !known {
				found.add("node %q claims container %q on %q, which isn't in the facts", node.ID, key.name, key.machine)
				continue
			}
			node.Containers[i] = details
			claimed[key] = true
		}
	}

	for _, f := range facts {
		if claimed[containerKey{f.Machine, f.Name}] {
			continue
		}
		id := "container:" + f.Machine + "/" + f.Name
		if !slices.ContainsFunc(m.Machines, func(machine Machine) bool { return machine.ID == f.Machine }) {
			found.add("the facts put container %q on %q, which isn't a machine", f.Name, f.Machine)
		}
		if slices.ContainsFunc(m.Nodes, func(node Node) bool { return node.ID == id }) {
			found.add("the id %q is used more than once", id)
		}
		m.Nodes = append(m.Nodes, Node{
			ID: id, Name: f.Name, On: f.Machine, Kind: "service", Group: "Not described yet",
			Containers: []Container{f.Container},
		})
	}
	return found
}

// fillLists makes every absent list empty, so the page gets [] and never null.
func (m *Map) fillLists() {
	m.Machines = orEmpty(m.Machines)
	m.Nodes = orEmpty(m.Nodes)
	m.Links = orEmpty(m.Links)
	for i := range m.Nodes {
		node := &m.Nodes[i]
		node.Containers = orEmpty(node.Containers)
		for j := range node.Containers {
			container := &node.Containers[j]
			container.Ports = orEmpty(container.Ports)
			container.Networks = orEmpty(container.Networks)
			container.Storage = orEmpty(container.Storage)
		}
	}
}

func orEmpty[T any](list []T) []T {
	if list == nil {
		return []T{}
	}
	return list
}
