'use strict'

/* The page has one state object. Every change goes through render(), which
   describes the whole page from it, patches the document to match, and then
   draws the links between the boxes. What's on show lives in the URL hash, so
   the back button and a shared link both work. */

const LEVELS = [[1, 'Machines'], [2, 'Services'], [3, 'Details']]

const KINDS = {
  relies: { toggle: 'Relies on', one: 'relies on', many: 'rely on', out: 'Relies on', in: 'Relied on by' },
  talks: { toggle: 'Talks to', one: 'talks to', many: 'talk to', out: 'Talks to', in: 'Talked to by' },
  public: { toggle: 'Reachable from outside', one: 'way in to', many: 'ways in to' },
}

const STATES = {
  up: { word: 'Up', count: 'up' },
  down: { word: 'Down', count: 'down' },
  unknown: { word: "Can't tell", count: "can't tell" },
  off: { word: 'Off', count: 'off on purpose' },
}

const state = {
  map: null, // see index()
  health: null, // the last answer from api/health
  skew: 0, // server clock minus this one's, so a wrong clock here can't make data look fresh
  heard: 0, // when the server last answered
  failures: 0, // in a row
  logs: null, // {node, loading, lines, error}
  view: readHash(),
}

/* What's on show */

function readHash() {
  const q = new URLSearchParams(location.hash.slice(1))
  const show = (q.get('show') ?? 'relies').split(',')
  return {
    level: [1, 2, 3].includes(+q.get('level')) ? +q.get('level') : 2,
    kinds: Object.keys(KINDS).filter((k) => show.includes(k)),
    outside: show.includes('outside'),
    selected: q.get('sel'),
    at: q.get('at'), // a machine to scroll to, on the way in from level 1
  }
}

function hashFor(change) {
  const v = { ...state.view, at: null, ...change }
  const q = new URLSearchParams({ level: v.level, show: [...v.kinds, ...(v.outside ? ['outside'] : [])].join(',') })
  if (v.selected) q.set('sel', v.selected)
  if (v.at) q.set('at', v.at)
  return '#' + q
}

// A link to a thing. Level 1 has only machines, so a node there opens at level 2.
const hrefTo = (id) => hashFor({ selected: id, level: state.view.level === 1 && !state.map.byId.get(id)?.isMachine ? 2 : state.view.level })

function go(change) {
  history.pushState(null, '', hashFor(change))
  arrive()
}

function arrive() {
  const before = state.view
  state.view = readHash()
  const { selected, level, at } = state.view
  if (selected !== before.selected) state.logs = null // opening a thing again should show its newest
  // Boxes for the outside world can come and go above: keep what was tapped where it was.
  const pivot = level === before.level && scrollY > 0 && boxOf(selected || before.selected)
  const was = pivot && pivot.getBoundingClientRect().top
  render()
  if (pivot?.isConnected) scrollBy({ top: pivot.getBoundingClientRect().top - was, behavior: 'instant' })

  if (at && level !== before.level) {
    boxOf(at)?.focus({ preventScroll: true })
    boxOf(at)?.closest('.place').scrollIntoView({ block: 'start' })
  } else if (selected && selected !== before.selected) {
    document.getElementById('side').scrollTop = 0 // or it opens as far down as the last one was
    document.getElementById('panel-title')?.focus({ preventScroll: true })
    boxOf(selected)?.scrollIntoView({ block: 'nearest' })
  } else if (!selected && before.selected) {
    // An outside thing's box can go when the panel does.
    const back = boxOf(before.selected) || document.querySelector('.levels [aria-pressed=true]')
    back?.focus({ preventScroll: true })
  }
}

const boxOf = (id) => document.getElementById('box:' + id)

/* The map: what the server sends, indexed. Go sends null for an empty list. */

function index(raw) {
  const machines = raw.machines || []
  const nodes = raw.nodes || []
  const byId = new Map()
  for (const m of machines) byId.set(m.id, { ...m, isMachine: true, containers: [], nodes: [] })
  for (const n of nodes) {
    const node = { ...n, containers: n.containers || [], isOutside: n.on === 'outside' }
    byId.set(n.id, node)
    byId.get(n.on)?.nodes?.push(node)
  }
  const links = (raw.links || []).filter((l) => KINDS[l.kind] && byId.has(l.from) && byId.has(l.to))
  const all = [...byId.values()]
  return { version: raw.version, title: raw.title, byId, links, all, machines: all.filter((x) => x.isMachine), outside: all.filter((x) => x.isOutside) }
}

// Every way from outside to a thing, as lists of links, outermost first.
function waysIn(id, seen = [id]) {
  const ways = []
  for (const link of state.map.links) {
    if (link.kind !== 'public' || link.to !== id || seen.includes(link.from)) continue
    const before = waysIn(link.from, [...seen, link.from])
    for (const way of before.length ? before : [[]]) ways.push([...way, link])
  }
  return ways
}

/* Health */

const age = () => Date.now() + state.skew - Date.parse(state.health.at)

// Why the states can't be believed, or null when they can.
function doubt() {
  if (state.failures > 1) return 'unreachable'
  if (!state.health?.at) return 'waiting'
  return age() > Math.max(60, state.health.every * 3) * 1000 ? 'stale' : null
}

function checksOf(thing) {
  return state.health?.states?.[thing.id]?.checks || []
}

// null for a thing outside that nothing checks. It has no state to show.
function stateOf(thing) {
  if (thing.off) return 'off'
  if (thing.isOutside && !checksOf(thing).length) return null
  if (doubt()) return 'unknown'
  const s = state.health.states?.[thing.id]?.state
  return STATES[s] ? s : 'unknown'
}

function count(things) {
  const n = { up: 0, down: 0, unknown: 0, off: 0 }
  for (const t of things) { const s = stateOf(t); if (s) n[s]++ }
  return n
}

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 5) return 'just now'
  const [n, unit] = s < 60 ? [s, 'second'] : s < 3600 ? [Math.floor(s / 60), 'minute'] : s < 86400 ? [Math.floor(s / 3600), 'hour'] : [Math.floor(s / 86400), 'day']
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`
}

/* Talking to the server */

async function get(path) {
  const res = await fetch(path, { signal: AbortSignal.timeout(10000), cache: 'no-store' })
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new Error(body?.error || `the server answered ${res.status}`)
  if (!body) throw new Error('the answer was cut off')
  return { body, date: Date.parse(res.headers.get('Date')) || Date.now() }
}

let timer
let polling = false

async function poll() {
  if (polling) return
  polling = true
  clearTimeout(timer)
  try {
    const { body, date } = await get('api/health')
    const health = readHealth(body)
    if (health.map !== state.map?.version) state.map = index((await get('api/map')).body)
    Object.assign(state, { health, skew: date - Date.now(), heard: Date.now(), failures: 0 })
  } catch {
    state.failures++
  }
  polling = false
  // Before drawing, so that nothing that goes wrong there can stop the polling.
  // One failure can be a phone waking up, so try again quickly before saying anything.
  const wait = state.failures === 1 ? 2 : state.failures ? 10 : state.health.at ? state.health.every : 2
  if (!document.hidden) timer = setTimeout(poll, wait * 1000)
  const first = !document.getElementById('map').firstChild
  render()
  if (first && state.view.selected) boxOf(state.view.selected)?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
}

// Checks an answer before anything trusts it: a time that can't be read would
// never look old.
function readHealth({ at, every, map, states }) {
  if (typeof at !== 'string' || (at && isNaN(Date.parse(at))) || !(every > 0) || !states) throw new Error('that is not health')
  for (const s of Object.values(states)) s.checks = (s.checks || []).filter(Boolean)
  return { at, every, map, states }
}

async function loadLogs(id) {
  // `outage` marks lines fetched for a thing that's down, see render().
  const outage = stateOf(state.map.byId.get(id)) === 'down'
  const mine = state.logs = { node: id, outage, loading: true, lines: state.logs?.node === id ? state.logs.lines : null }
  render()
  try {
    mine.lines = (await get('api/logs?node=' + encodeURIComponent(id))).body.lines || []
  } catch (err) {
    mine.error = err.name === 'TimeoutError' || err.name === 'TypeError' ? "the server didn't answer" : err.message
  }
  mine.loading = false
  if (state.logs !== mine) return // something else was opened meanwhile
  render()
  const box = document.getElementById('log')
  if (box) box.scrollTop = box.scrollHeight
}

/* Describing the page. h() makes a plain object; patch() makes the document match. */

function h(name, attrs, ...kids) {
  const [tag, ...classes] = name.split('.')
  return { tag, attrs: { class: classes.join(' ') || null, ...attrs }, kids: kids.flat(9).filter((k) => k != null && k !== false).map((k) => k.tag ? k : String(k)) }
}

function patch(parent, kids) {
  const keyed = new Map()
  const keep = new Set(kids.map((k) => k.attrs?.key).filter(Boolean))
  for (const el of [...parent.children]) {
    if (!el.key) continue
    if (keep.has(el.key)) keyed.set(el.key, el)
    else el.remove()
  }
  let at = parent.firstChild
  for (const kid of kids) {
    let el
    if (typeof kid === 'string') {
      el = at?.nodeType === 3 ? at : document.createTextNode('')
      if (el.data !== kid) el.data = kid
    } else {
      const { key } = kid.attrs
      el = key ? keyed.get(key) : at?.nodeType === 1 && !at.key && at.localName === kid.tag ? at : null
      if (!el) { el = document.createElement(kid.tag); el.key = key }
      setAttrs(el, kid.attrs)
      patch(el, kid.kids)
    }
    if (el === at) at = at.nextSibling
    else parent.insertBefore(el, at)
  }
  while (at) { const next = at.nextSibling; at.remove(); at = next }
}

function setAttrs(el, attrs) {
  for (const a of [...el.attributes]) if (attrs[a.name] == null && a.name !== 'style') el.removeAttribute(a.name)
  for (const [name, value] of Object.entries(attrs)) {
    if (name === 'key' || value == null) continue
    if (name === 'checked') el.checked = value
    else if (name === 'span' || name === 'rest') el.style.setProperty('--' + name, value)
    else if (el.getAttribute(name) !== String(value)) el.setAttribute(name, value)
  }
}

const mark = (s) => s && h('i.mark', { 'data-state': s })
const hidden = (text) => h('span.sr', {}, text)

function nameLink(thing) {
  const s = stateOf(thing)
  return h('a.name', { href: hrefTo(thing.id) }, mark(s), h('span', {}, thing.name), s && hidden(', ' + STATES[s].word))
}

/* The top: what's wrong first, then how old the data is */

function headline() {
  if (!state.map) return state.failures > 1 ? ["Can't load the map"] : ['Loading the map']
  if (!state.map.all.length) return ['Nothing is on the map yet']
  const why = doubt()
  if (why === 'waiting') return ['Running the first checks']
  if (why) return ["Can't tell what's healthy"]
  const things = [...state.map.machines, ...state.map.all.filter((x) => !x.isMachine)]
  const named = (s) => things.filter((t) => stateOf(t) === s)
  const list = (bad) => bad.slice(0, 6).flatMap((t, i) => [i ? ', ' : ' ', h('a', { href: hrefTo(t.id), key: t.id }, t.name)])
  const down = named('down')
  if (down.length) return [`${down.length} down:`, ...list(down), down.length > 6 && ` and ${down.length - 6} more`]
  if (!named('up').length) return ["Can't tell what's healthy"]
  return [named('unknown').length ? 'Nothing is down' : 'All is well']
}

function subline() {
  const why = doubt()
  if (why === 'unreachable') return `The map's server isn't answering. ${state.heard ? `It last answered ${ago(Date.now() - state.heard)}. ` : ''}Still trying.`
  if (!state.map?.all.length || why === 'waiting') return null
  if (why === 'stale') return `The server answers, but it last checked anything ${ago(age())}.`
  const n = count(state.map.all)
  return `${Object.keys(STATES).filter((s) => n[s] && s !== 'down').map((s) => `${n[s]} ${STATES[s].count}`).join(', ')}. Checked ${ago(age())}.`
}

function header() {
  return [
    h('h1', {}, state.map?.title || 'Homelab map'),
    h('p.headline', { role: 'status', 'data-doubt': doubt() || null }, headline()),
    h('p.sub', {}, subline()),
  ]
}

function controls() {
  if (!state.map) return []
  const { level, kinds, outside } = state.view
  const box = (value, checked, ...label) => h('label.toggle', {}, h('input', { type: 'checkbox', value, checked, id: 'show-' + value }), label)
  return [
    h('div.levels', { role: 'group', 'aria-label': 'Level of detail' }, LEVELS.map(([n, name]) =>
      h('button', { type: 'button', 'data-level': n, 'aria-pressed': n === level }, name))),
    h('div.toggles', { role: 'group', 'aria-label': 'Connections' },
      Object.entries(KINDS).map(([kind, k]) => box(kind, kinds.includes(kind), h('i.sample', { 'data-kind': kind }), k.toggle)),
      box('outside', outside, 'Outside world')),
  ]
}

/* The boxes */

// What's on show, and which links to draw. `lit` is null unless something with links is selected.
function scene() {
  const { map, view } = state
  const on = new Set(view.kinds)
  const selected = map.byId.get(view.selected)
  const chosen = new Set()
  if (selected) {
    for (const l of map.links) if (l.from === selected.id || l.to === selected.id) chosen.add(l)
    for (const way of waysIn(selected.id)) for (const l of way) chosen.add(l)
  }
  // Outside things are a layer, but a way in means nothing without its outer
  // end, so showing the ways in (or a selected thing's links) brings those with it.
  const shown = map.links.filter((l) => on.has(l.kind) || chosen.has(l))
  const needed = new Set(shown.filter((l) => l.kind === 'public' || chosen.has(l)).flatMap((l) => [l.from, l.to]))
  const outside = map.outside.filter((n) => view.outside || needed.has(n.id) || n === selected)
  const visible = new Set([...map.all.filter((x) => !x.isOutside), ...outside].map((x) => x.id))
  let links = shown.filter((l) => visible.has(l.from) && visible.has(l.to))
  let lit = chosen.size ? new Set([selected.id, ...[...chosen].flatMap((l) => [l.from, l.to])]) : null

  if (view.level === 1) {
    // One line for each pair of machines, saying what it stands for, and one of its own for a way in.
    const place = (id) => { const x = map.byId.get(id); return x.isMachine ? x.id : x.on }
    const merged = new Map()
    for (const l of links) {
      const [from, to] = [place(l.from), place(l.to)]
      if (from === to) continue
      const way = l.kind === 'public'
      const key = way ? `${from} ${to} in` : [from, to].sort().join(' ')
      if (!merged.has(key)) merged.set(key, { from, to, kind: l.kind, both: !way, counts: {} })
      const m = merged.get(key)
      if (l.kind === 'relies') m.kind = 'relies'
      const target = `${l.kind} ${to}`
      m.counts[target] = (m.counts[target] || 0) + 1
    }
    links = [...merged.values()]
    lit = null
  } else {
    links = links.map((l) => ({ ...l, lit: lit ? chosen.has(l) : null }))
  }
  // Mark what can be reached, so the way in shows on the boxes as well as the lines.
  const reachable = new Set(on.has('public') ? map.links.filter((l) => l.kind === 'public').map((l) => l.to) : [])
  return { links, outside, lit, reachable }
}

function groupsOf(nodes) {
  const groups = new Map()
  for (const n of nodes) groups.set(n.group || '', [...(groups.get(n.group || '') || []), n])
  return [...groups]
}

function nodeBox(node, { lit, reachable }) {
  const s = stateOf(node)
  const { selected, level } = state.view
  const detail = (label, list) => list?.length ? h('span.fact', {}, h('b', {}, label), ' ', list.join(', ')) : null
  return h('button.box', {
    type: 'button', id: 'box:' + node.id, key: node.id, 'data-box': node.id, title: node.about || null,
    'data-state': s, 'data-dim': lit && !lit.has(node.id) ? '' : null, 'data-reachable': reachable.has(node.id) ? '' : null,
    'aria-expanded': node.id === selected,
  },
  h('span.line', {}, mark(s), h('span.label', {}, node.name),
    s && (s === 'up' ? hidden(', Up') : h('span.word', {}, STATES[s].word))),
  node.about && h('span.about', {}, node.about),
  level === 3 && node.containers.map((c) => h('span.container', {}, h('span.mono', {}, c.name),
    detail('Ports', c.ports), detail('Networks', c.networks), detail('Storage', c.storage))))
}

// Few enough columns that short groups sit side by side, and none leaves one box on a row of its own.
const spanFor = (n) => n < 5 ? n : n < 7 ? 3 : 4

const groupsView = (nodes, sc) => h('div.groups', {}, groupsOf(nodes).map(([group, list]) =>
  h('section.group', { key: group, span: spanFor(list.length) },
    group && h('h3', {}, h('span', { 'data-wall': '' }, group)),
    list.map((n) => nodeBox(n, sc)))))

function tally(things) {
  const n = count(things)
  return h('span.tally', {}, Object.keys(STATES).filter((s) => n[s]).map((s) => h('span', {}, mark(s), `${n[s]} ${STATES[s].count}`)))
}

function machineCard(m) {
  const s = stateOf(m)
  const bad = m.nodes.filter((n) => stateOf(n) === 'down')
  return h('button.box.card', { type: 'button', id: 'box:' + m.id, key: 'card', 'data-box': m.id, 'data-zoom': m.id, 'data-state': s },
    h('span.line', {}, mark(s), h('span.label', {}, m.name), s === 'up' ? hidden(', Up') : h('span.word', {}, STATES[s].word)),
    h('span.about', {}, m.about),
    tally(m.nodes),
    bad.length > 0 && h('span.bad', {}, 'Down: ', bad.map((n) => n.name).join(', ')),
    h('span.dots', { 'aria-hidden': 'true' }, groupsOf(m.nodes).map(([group, list]) => [h('span', {}, group), h('span', {}, list.map((n) => mark(stateOf(n))))])))
}

function map(sc) {
  const { level, selected } = state.view
  const onMachines = state.map.machines.reduce((n, m) => n + m.nodes.length, 0)
  const outside = sc.outside.length > 0 && h('section.place.outside', { key: 'outside' }, level === 1
    ? h('button.box.card', { type: 'button', id: 'box:outside', key: 'card', 'data-box': 'outside', 'data-zoom': 'outside' },
      h('span.line', {}, h('span.label', {}, 'Outside world')), h('span.about', {}, sc.outside.map((n) => n.name).join(', ')))
    : [h('h2.place-name', { id: 'box:outside', tabindex: -1 }, h('span', { 'data-wall': '' }, 'Outside world')), h('div.strip', {}, sc.outside.map((n) => nodeBox(n, sc)))])
  return [outside, h('div.machines', { key: 'machines', rest: Math.max(1, state.map.machines.length - 2) }, state.map.machines.map((m) => {
    const s = stateOf(m)
    // One machine usually runs nearly everything: give it the wide column and stack the rest beside it.
    const big = m.nodes.length > onMachines / 2
    return h('section.place', { key: m.id, 'data-big': big ? '' : null, span: state.map.machines.length - 1 }, level === 1 ? machineCard(m) : [
      h('h2.place-name', { key: 'name' }, h('button', { type: 'button', id: 'box:' + m.id, 'data-box': m.id, 'data-state': s, 'data-wall': '', 'aria-expanded': m.id === selected },
        mark(s), h('span', {}, m.name), h('span.word', {}, s === 'up' ? hidden('Up') : STATES[s].word))),
      groupsView(m.nodes, sc)])
  }))].filter(Boolean)
}

/* The side: what's selected, or else what needs a look */

function side() {
  if (!state.map) return []
  const thing = state.map.byId.get(state.view.selected)
  return [thing ? panel(thing) : overview()]
}

function overview() {
  const why = doubt()
  const section = (s, note) => {
    const things = state.map.all.filter((t) => stateOf(t) === s)
    return things.length > 0 && h('section', { key: s }, h('h3', {}, mark(s), ` ${STATES[s].word}`),
      h('ul.things', {}, things.map((t) => h('li', { key: t.id }, nameLink(t), h('p', {}, note(t))))))
  }
  const reason = (t) => checksOf(t).filter((c) => c.state !== 'up').map((c) => `${c.what}: ${c.detail || STATES[c.state]?.word}`).join('. ') || 'Nothing checks it.'
  return h('div.overview', { key: 'overview' },
    why ? null : [section('down', reason), section('unknown', reason)],
    section('off', (t) => t.off),
    h('p.hint', {}, 'Choose anything on the map to see what it is and what depends on it.'))
}

function panel(thing) {
  const { map } = state
  const s = stateOf(thing)
  const checks = checksOf(thing)
  const machine = map.byId.get(thing.on)
  const kind = thing.isMachine ? 'Machine' : thing.isOutside ? 'Outside' : thing.kind === 'agent' ? 'Agent' : 'Service'
  const lists = Object.entries(KINDS).filter(([k]) => k !== 'public').flatMap(([kind_, k]) => [
    [k.out, map.links.filter((l) => l.kind === kind_ && l.from === thing.id).map((l) => [l.to, l.about])],
    [k.in, map.links.filter((l) => l.kind === kind_ && l.to === thing.id).map((l) => [l.from, l.about])]])
  const isDown = s === 'down'
  const logs = thing.containers.length > 0 ? logsView(thing, isDown) : isDown && !thing.isMachine && h('p.note', {}, "It doesn't run in a container, so there are no logs here.")
  return h('article.panel', { key: thing.id, 'aria-labelledby': 'panel-title' },
    h('div.panel-head', {},
      h('div', {},
        h('h2', { id: 'panel-title', tabindex: -1 }, thing.name),
        h('p.where', {}, kind, machine && [' on ', h('a', { href: hrefTo(machine.id) }, machine.name)], thing.address && `, ${thing.address}`)),
      h('button.close', { type: 'button', 'data-close': '' }, 'Close')),
    s && h('p.verdict', { 'data-state': s }, mark(s), h('strong', {}, STATES[s].word),
      s === 'off' ? h('span', {}, thing.off)
        : isDown ? h('span', {}, checks.filter((c) => c.state === 'down').map((c) => `${c.what}: ${c.detail || 'down'}`).join('. '))
          : doubt() && h('span', {}, 'The results below may be out of date.')),
    isDown && logs,
    thing.about && h('p.what', {}, thing.about),
    /^https?:\/\//i.test(thing.open || '') && h('p', {}, h('a.open', { href: thing.open, target: '_blank', rel: 'noopener noreferrer' }, `Open ${thing.name}`)),
    checks.length > 0 && h('section', {}, h('h3', {}, doubt() ? 'Last results' : 'Checks'), h('ul.checks', {}, checks.map((c) =>
      h('li', {}, mark(STATES[c.state] && !doubt() ? c.state : 'unknown'), h('span', {}, h('b', {}, c.what), ' ', c.detail || STATES[c.state]?.word))))),
    thing.isMachine && h('section', {}, h('h3', {}, 'On it'), h('ul.things', {}, thing.nodes.map((n) => h('li', {}, nameLink(n))))),
    lists.map(([title, items]) => items.length > 0 && h('section', { key: title }, h('h3', {}, title),
      h('ul.things', {}, items.map(([id, about]) => h('li', {}, nameLink(map.byId.get(id)), about && h('p', {}, about)))))),
    reached(thing),
    thing.containers.length > 0 && h('section', {}, h('h3', {}, thing.containers.length > 1 ? 'Containers' : 'Container'), thing.containers.map(containerView)),
    !isDown && logs)
}

function reached(thing) {
  const { map } = state
  const step = (id) => nameLink(map.byId.get(id))
  const leads = map.links.filter((l) => l.kind === 'public' && l.from === thing.id)
  const ways = waysIn(thing.id)
  return [leads.length > 0 && h('section', { key: 'leads' }, h('h3', {}, 'Way in to'), h('ul.things', {}, leads.map((l) => h('li', {}, step(l.to), l.about && h('p', {}, l.about))))),
    (ways.length > 0 || !(thing.isOutside || thing.isMachine)) && h('section', { key: 'ways' }, h('h3', {}, 'From outside'), ways.length
    ? h('ul.ways', {}, ways.map((way) => h('li', {}, way.map((l) => [step(l.from), h('span.then', {}, ' to ')]), h('span', {}, thing.name), way.at(-1).about && h('p', {}, way.at(-1).about))))
    : h('p', {}, "It can't be reached directly from outside."))]
}

function containerView(c) {
  const row = (label, list) => list?.length ? [h('dt', {}, label), h('dd', {}, list.join(', '))] : null
  return h('dl.facts', {}, h('dt', {}, 'Name'), h('dd', {}, c.name), row('Image', c.image && [c.image]), row('Ports', c.ports), row('Networks', c.networks), row('Storage', c.storage))
}

function logsView(thing, isDown) {
  const logs = state.logs?.node === thing.id ? state.logs : null
  const several = new Set(logs?.lines?.map((l) => l.container)).size > 1
  const today = new Date().toDateString()
  const line = (l) => {
    const at = new Date(l.at)
    const day = at.toDateString() === today ? '' : at.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' '
    return h('p', {}, h('time', { datetime: l.at }, day + at.toLocaleTimeString(undefined, { hour12: false })), ' ',
      several && [h('b', {}, l.container), ' '], l.text.replace(/\u001b\[[\d;]*[A-Za-z]/g, '')) // terminal colours
  }
  return h('section.logs', { key: 'logs' },
    h('div.logs-head', {}, h('h3', {}, isDown ? 'Latest logs' : 'Logs'),
      h('button', { type: 'button', 'data-logs': thing.id, 'aria-disabled': logs?.loading ? 'true' : null }, logs?.loading ? 'Loading' : logs ? 'Refresh' : 'Show logs')),
    logs?.error && h('p.note', {}, `Can't get the logs: ${logs.error}.`),
    logs?.lines && (logs.lines.length ? h('div.log', { id: 'log', key: 'log', tabindex: 0, role: 'region', 'aria-label': `Logs from ${thing.name}` }, logs.lines.map(line)) : h('p.note', {}, 'No log lines lately.')))
}

/* Rendering */

function render() {
  const focused = document.activeElement
  const sc = state.map && scene()
  const thing = state.map?.byId.get(state.view.selected)
  document.body.dataset.level = state.view.level
  document.body.toggleAttribute('data-open', Boolean(thing))
  patch(document.getElementById('top'), header())
  patch(document.getElementById('controls'), controls())
  patch(document.getElementById('map'), sc ? map(sc) : [])
  patch(document.getElementById('side'), side())
  // Moving an element in the document takes focus off it.
  if (focused !== document.activeElement && focused.isConnected) focused.focus({ preventScroll: true })
  document.title = [state.map && !doubt() && count(state.map.all).down ? `${count(state.map.all).down} down` : '', state.map?.title || 'Homelab map'].filter(Boolean).join(', ')
  drawLinks(sc ? sc.links : [])
  // Once per outage: when a thing comes back, forget that its lines were for the last one.
  const isDown = thing && stateOf(thing) === 'down'
  if (state.logs && !isDown) state.logs.outage = false
  if (isDown && thing.containers.length && !(state.logs?.node === thing.id && state.logs.outage)) loadLogs(thing.id)
}

/* Drawing the links.

   Lines run in the gaps between boxes, never across one. The gaps form a grid;
   each link takes the cheapest way through it, and links of one kind to the
   same place join up, so ten things that rely on one thing arrive as one line.
   Lines that share a gap are then spread out side by side. */

const SVG = 'http://www.w3.org/2000/svg'
let drawn = ''

function drawLinks(links = state.map ? scene().links : []) {
  const canvas = document.getElementById('canvas')
  const svg = document.getElementById('links')
  const base = canvas.getBoundingClientRect()
  const rect = (el) => {
    const r = el.getBoundingClientRect()
    return { l: r.left - base.left, t: r.top - base.top, r: r.right - base.left, b: r.bottom - base.top }
  }
  const boxes = [...canvas.querySelectorAll('[data-box]')].map((el) => ({ id: el.dataset.box, ...rect(el) }))
  const walls = [...canvas.querySelectorAll('[data-wall]:not([data-box])')].map((el) => ({ id: null, ...rect(el) }))
  const input = JSON.stringify([boxes, walls, links])
  if (input === drawn) return
  drawn = input

  const far = getComputedStyle(canvas.querySelector('.machines') || canvas)
  const merged = state.view.level === 1
  const gap = merged ? { x: parseFloat(far.columnGap) / 2, y: parseFloat(far.rowGap) / 2 } : { x: 10, y: 10 }
  // Lit links go last, so they're drawn on top.
  const routes = route(boxes, walls, links, { width: base.width, height: base.height }, gap, merged)
    .sort((a, b) => Number(a.link.lit || false) - Number(b.link.lit || false))
  const heads = new Set()
  const out = []
  const add = (tag, attrs, text) => {
    const el = document.createElementNS(SVG, tag)
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
    if (text) el.textContent = text
    out.push(el)
  }
  for (const { link, points } of routes) {
    const look = { 'data-kind': link.kind, 'data-lit': link.lit == null ? '' : link.lit }
    add('path', { class: 'link', d: roundedPath(points, link.both ? 0 : 5), ...look, 'data-from': link.from, 'data-to': link.to })
    if (link.both) continue // its label says which way each part goes
    const head = arrowHead(points)
    if (!heads.has(head + link.lit)) add('path', { class: 'head', d: head, ...look })
    heads.add(head + link.lit)
  }
  const taken = boxes.map((b) => ({ ...b }))
  for (const { link, points } of routes) {
    if (!link.counts) continue
    const rows = Object.entries(link.counts).map(([target, n]) => {
      const [kind, id] = target.split(' ')
      return [kind, `${n} ${KINDS[kind][n === 1 ? 'one' : 'many']} ${state.map.byId.get(id)?.name || 'outside'}`]
    })
    const [x, y] = labelSpot(points, Math.max(...rows.map((r) => r[1].length)) * 8, rows.length * 20, taken, base.width)
    rows.forEach(([kind, text], i) => add('text', { class: 'count', x, y: y + (i - (rows.length - 1) / 2) * 20, 'data-kind': kind }, text))
  }
  svg.setAttribute('width', base.width)
  svg.setAttribute('height', base.height)
  svg.replaceChildren(...out)
}

// `gap` is from a box to the line beside it: half the space between boxes.
function route(boxes, walls, links, size, gap, merged) {
  const byId = new Map(boxes.map((b) => [b.id, b]))
  const lines = (lo, hi, gap, max) => {
    const all = boxes.flatMap((b) => [[b[lo] - gap, false], [(b[lo] + b[hi]) / 2, true], [b[hi] + gap, false]])
      .filter(([v]) => v > 1 && v < max - 1).sort((a, b) => a[0] - b[0])
    const kept = []
    for (const [v, middle] of all) {
      const last = kept.at(-1)
      if (last && v - last.v < 4) last.middle ||= middle
      else kept.push({ v, middle })
    }
    return kept
  }
  const xs = lines('l', 'r', gap.x, size.width)
  const ys = lines('t', 'b', gap.y, size.height)
  const W = xs.length, H = ys.length
  if (!W || !H) return [] // mid-resize the map can have no width, so no gaps
  const blocks = [...boxes, ...walls]

  // What stands between each crossing and the next one right (0) or down (1): nothing, one box, or a wall.
  const FREE = -1, WALL = -2
  const between = [new Int16Array(W * H).fill(WALL), new Int16Array(W * H).fill(WALL)]
  const blocker = (x0, y0, x1, y1) => {
    let found = FREE
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      if (x1 < b.l - 2 || x0 > b.r + 2 || y1 < b.t - 2 || y0 > b.b + 2) continue
      if (b.id === null || found !== FREE) return WALL
      found = i
    }
    return found
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (x + 1 < W) between[0][y * W + x] = blocker(xs[x].v, ys[y].v, xs[x + 1].v, ys[y].v)
    if (y + 1 < H) between[1][y * W + x] = blocker(xs[x].v, ys[y].v, xs[x].v, ys[y + 1].v)
  }
  const nearest = (list, v) => list.reduce((best, l, i) => Math.abs(l.v - v) < Math.abs(list[best].v - v) ? i : best, 0)
  const centre = (b) => nearest(ys, (b.t + b.b) / 2) * W + nearest(xs, (b.l + b.r) / 2)

  const traffic = new Map() // step: how many trees use it
  const trees = new Map()
  for (const link of links) {
    if (link.from === link.to || !byId.has(link.from) || !byId.has(link.to)) continue
    const key = `${link.kind} ${link.to} ${merged ? link.from : link.lit}`
    if (!trees.has(key)) trees.set(key, { to: byId.get(link.to), links: [], next: new Map(), steps: new Set(), offX: new Map(), offY: new Map() })
    trees.get(key).links.push(link)
  }

  const dist = (a, b) => Math.abs(a.l + a.r - b.l - b.r) + Math.abs(a.t + a.b - b.t - b.b)
  for (const tree of trees.values()) {
    const end = centre(tree.to)
    const target = blocks.indexOf(tree.to)
    tree.next.set(end, null)
    tree.links.sort((a, b) => dist(byId.get(a.from), tree.to) - dist(byId.get(b.from), tree.to))
    for (const link of tree.links) {
      const from = byId.get(link.from)
      const path = cheapest(centre(from), (at) => tree.next.has(at), blocks.indexOf(from), target)
      if (!path) continue
      for (let i = 1; i < path.length; i++) {
        if (!tree.next.has(path[i - 1])) tree.next.set(path[i - 1], path[i])
        const step = Math.min(path[i - 1], path[i]) * 2 + (Math.abs(path[i] - path[i - 1]) === 1 ? 0 : 1)
        if (!tree.steps.has(step)) { tree.steps.add(step); traffic.set(step, (traffic.get(step) || 0) + 1) }
      }
    }
  }

  function cheapest(start, isGoal, a, b) {
    const cost = new Float64Array(W * H * 2).fill(Infinity)
    const came = new Int32Array(W * H * 2).fill(-1)
    const heap = new Heap()
    for (const way of [0, 1]) { cost[start * 2 + way] = 0; heap.push(0, start * 2 + way) }
    while (heap.size) {
      const [c, node] = heap.pop()
      if (c > cost[node]) continue
      const at = node >> 1, way = node & 1
      if (isGoal(at)) {
        const path = []
        for (let n = node; n !== -1; n = came[n]) if (path.at(-1) !== n >> 1) path.push(n >> 1)
        return path.reverse()
      }
      const x = at % W, y = (at / W) | 0
      for (const [to, dir, low, length] of [
        x + 1 < W && [at + 1, 0, at, xs[x + 1]?.v - xs[x].v], x > 0 && [at - 1, 0, at - 1, xs[x].v - xs[x - 1]?.v],
        y + 1 < H && [at + W, 1, at, ys[y + 1]?.v - ys[y].v], y > 0 && [at - W, 1, at - W, ys[y].v - ys[y - 1]?.v],
      ].filter(Boolean)) {
        const block = between[dir][low]
        if (block !== FREE && block !== a && block !== b) continue
        // A bend costs as much as a short detour, and a busy gap a little more than a quiet one.
        const c2 = c + length * (1 + 0.12 * (traffic.get(low * 2 + dir) || 0)) + (dir === way ? 0 : 40)
        if (c2 < cost[to * 2 + dir]) { cost[to * 2 + dir] = c2; came[to * 2 + dir] = node; heap.push(c2, to * 2 + dir) }
      }
    }
    return null
  }

  // Give each tree a place of its own in every gap it runs along.
  const spread = (list, dir, lo, hi, max) => {
    list.forEach((line, i) => {
      const runs = []
      for (const tree of trees.values()) {
        let from = Infinity, to = -Infinity
        for (const step of tree.steps) {
          if (step % 2 !== dir) continue
          const at = step >> 1, [x, y] = [at % W, (at / W) | 0]
          if ((dir ? x : y) !== i) continue
          const other = dir ? ys : xs, k = dir ? y : x
          from = Math.min(from, other[k].v); to = Math.max(to, other[k + 1].v)
        }
        if (from < to) runs.push({ tree, from, to })
      }
      if (!runs.length) return
      runs.sort((a, b) => a.from - b.from)
      const lanes = [] // where each lane is free from
      for (const run of runs) {
        run.lane = lanes.findIndex((end) => end < run.from - 4)
        if (run.lane < 0) run.lane = lanes.length
        lanes[run.lane] = run.to
      }
      // How much room there is, from the boxes beside this stretch.
      const [start, end] = [Math.min(...runs.map((r) => r.from)), Math.max(...runs.map((r) => r.to))]
      const [side0, side1] = dir ? ['t', 'b'] : ['l', 'r']
      let low = 0, high = max
      for (const b of blocks) {
        if (b[side1] < start || b[side0] > end) continue
        if (b[hi] <= line.v) low = Math.max(low, b[hi])
        else if (b[lo] >= line.v) high = Math.min(high, b[lo])
      }
      // Two lines of the grid can share one wide space: each keeps to its half.
      const [prev, next] = [list[i - 1]?.v ?? -Infinity, list[i + 1]?.v ?? Infinity]
      const alone = prev <= low && next >= high
      if (!line.middle && !alone) { low = Math.max(low, (prev + line.v) / 2); high = Math.min(high, (next + line.v) / 2) }
      const room = line.middle ? Math.min(merged ? 320 : 28, high - low) : high - low - 6
      const pitch = Math.min(merged ? 40 : 5, room / Math.max(1, lanes.length))
      const mid = !line.middle && (alone ? high - low < 64 : lanes.length > 1) ? (low + high) / 2 : line.v
      for (const run of runs) (dir ? run.tree.offX : run.tree.offY).set(i, mid + (run.lane - (lanes.length - 1) / 2) * pitch)
    })
  }
  spread(xs, 1, 'l', 'r', size.width)
  spread(ys, 0, 't', 'b', size.height)

  const routes = []
  for (const tree of trees.values()) for (const link of tree.links) {
    const points = []
    for (let at = centre(byId.get(link.from)); at != null; at = tree.next.get(at)) {
      const x = at % W, y = (at / W) | 0
      points.push([tree.offX.get(x) ?? xs[x].v, tree.offY.get(y) ?? ys[y].v])
    }
    if (points.length > 1) routes.push({ link, points: trim(simplify(points), byId.get(link.from), tree.to, link.both ? 0 : 2) })
  }
  return routes.filter((r) => r.points.length > 1)
}

class Heap {
  items = []
  get size() { return this.items.length }
  push(cost, value) {
    const a = this.items
    let i = a.push([cost, value]) - 1
    while (i && a[(i - 1) >> 1][0] > cost) { a[i] = a[(i - 1) >> 1]; i = (i - 1) >> 1 }
    a[i] = [cost, value]
  }
  pop() {
    const a = this.items, first = a[0], last = a.pop()
    if (!a.length) return first
    let i = 0
    for (;;) {
      let k = 2 * i + 1
      if (k >= a.length) break
      if (k + 1 < a.length && a[k + 1][0] < a[k][0]) k++
      if (a[k][0] >= last[0]) break
      a[i] = a[k]; i = k
    }
    a[i] = last
    return first
  }
}

// Drop the points in the middle of a straight run.
function simplify(points) {
  return points.filter((p, i) => {
    const a = points[i - 1], b = points[i + 1]
    return !a || !b || !((a[0] === p[0] && p[0] === b[0]) || (a[1] === p[1] && p[1] === b[1]))
  })
}

// Links run from centre to centre. Cut them off at the edges of the two boxes.
function trim(points, from, to, space) {
  const inside = ([x, y], b) => x > b.l && x < b.r && y > b.t && y < b.b
  const cut = (list, box, gap) => {
    while (list.length > 1 && inside(list[1], box)) list.shift()
    if (list.length < 2 || !inside(list[0], box)) return list
    const [x, y] = list[0], [nx, ny] = list[1]
    list[0] = nx > x ? [box.r + gap, y] : nx < x ? [box.l - gap, y] : ny > y ? [x, box.b + gap] : [x, box.t - gap]
    return list
  }
  return cut(cut([...points], from, 0).reverse(), to, space).reverse()
}

// Drawn from the far end back, so the dashes of links that join up line up too.
function roundedPath(points, forHead) {
  const p = [...points].reverse()
  const toward = (a, b, d) => {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    const k = Math.min(d, len / 2) / len
    return `${(a[0] + (b[0] - a[0]) * k).toFixed(1)} ${(a[1] + (b[1] - a[1]) * k).toFixed(1)}`
  }
  let d = `M${toward(p[0], p[1], forHead)}`
  for (let i = 1; i < p.length - 1; i++) d += `L${toward(p[i], p[i - 1], 7)}Q${p[i][0].toFixed(1)} ${p[i][1].toFixed(1)} ${toward(p[i], p[i + 1], 7)}`
  return d + `L${p.at(-1)[0].toFixed(1)} ${p.at(-1)[1].toFixed(1)}`
}

function arrowHead(points) {
  const [x, y] = points.at(-1), [px, py] = points.at(-2)
  const dx = Math.sign(x - px), dy = Math.sign(y - py)
  const at = (back, sideways) => `${(x - dx * back - dy * sideways).toFixed(1)} ${(y - dy * back + dx * sideways).toFixed(1)}`
  return `M${at(0, 0)}L${at(7, 4)}L${at(7, -4)}Z`
}

// Somewhere along the line where a label covers no box and no other label, on the longest stretch if it can.
function labelSpot(points, width, height, taken, room) {
  const length = ([a, b]) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1])
  const stretches = points.slice(1).map((p, i) => [points[i], p]).sort((a, b) => length(b) - length(a))
  const inside = (x) => Math.max(width / 2, Math.min(room - width / 2, x))
  const along = Array.from({ length: 41 }, (_, i) => 0.5 + (i % 2 ? 1 : -1) * Math.ceil(i / 2) / 42) // from the middle out
  const spots = stretches.flatMap(([a, b]) => along.map((k) => [inside(a[0] + (b[0] - a[0]) * k), a[1] + (b[1] - a[1]) * k]))
  const around = ([x, y]) => ({ l: x - width / 2, r: x + width / 2, t: y - height / 2, b: y + height / 2 })
  const overlap = (a, b) => Math.max(0, Math.min(a.r, b.r) - Math.max(a.l, b.l)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.t, b.t))
  const cost = (spot) => taken.reduce((sum, t) => sum + overlap(around(spot), t), 0)
  const best = spots.reduce((a, b) => cost(b) < cost(a) ? b : a)
  taken.push(around(best))
  return best
}

/* What people do */

document.addEventListener('click', (e) => {
  const el = e.target.closest('button')
  if (!el) return
  const d = el.dataset
  if (d.zoom) go({ level: 2, at: d.zoom, selected: null, outside: state.view.outside || d.zoom === 'outside' })
  else if (d.box) go({ selected: d.box === state.view.selected ? null : d.box })
  else if (d.level) go({ level: +d.level, selected: +d.level === 1 ? null : state.view.selected })
  else if (d.logs && !(state.logs?.loading && state.logs.node === d.logs)) loadLogs(d.logs)
  else if ('close' in d) go({ selected: null })
})

document.addEventListener('change', () => {
  const on = (id) => document.getElementById('show-' + id).checked
  go({ kinds: Object.keys(KINDS).filter(on), outside: on('outside') })
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.view.selected) go({ selected: null })
})

addEventListener('popstate', arrive)
// Turning a phone moves the sheet, which can then cover what was chosen.
matchMedia('(orientation: portrait)').addEventListener('change', () => requestAnimationFrame(() => boxOf(state.view.selected)?.scrollIntoView({ block: 'nearest', behavior: 'instant' })))
document.addEventListener('visibilitychange', () => document.hidden ? clearTimeout(timer) : (render(), poll()))
new ResizeObserver(() => drawLinks()).observe(document.getElementById('canvas'))
setInterval(() => { if (!document.hidden) render() }, 5000) // keeps "checked 20 seconds ago" true

render()
poll()
