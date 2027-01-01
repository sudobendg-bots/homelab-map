// An invented homelab of about the real size. Nothing here is a real address or name.
'use strict'

const machines = [
  { id: 'atlas', name: 'Atlas', address: '192.0.2.10', about: 'Small desktop in the cupboard. Runs nearly everything.' },
  { id: 'brook', name: 'Brook', address: '192.0.2.20', about: 'Raspberry Pi. The way in from outside, and DNS for the house.' },
  { id: 'cedar', name: 'Cedar', address: '192.0.2.30', about: 'Raspberry Pi. The website and its tunnel.' },
]

// id, name, group, about, ports of each container (none: it isn't in a container), extras
const on = (machine, kind, rows) => rows.map(([id, name, group, about, ports, extra = {}]) => ({
  id, name, on: machine, kind, group, about, open: '', off: '',
  containers: (ports || []).map(([container, ...published]) => ({
    name: container,
    image: `registry.example.com/${id}/${container}:1.4.2`,
    ports: published,
    networks: [`${id}_default`],
    storage: published.length ? [`/srv/${id}/${container}`] : [],
  })),
  ...extra,
}))

const nodes = [
  ...on('atlas', 'service', [
    ['films', 'Jellyfin', 'Media', 'Films, TV and music.', [['jellyfin', '8096']], { open: 'http://192.0.2.10:8096/' }],
    ['photos', 'Immich', 'Media', 'Photos from every phone in the house.', [['immich_server', '2283'], ['immich_machine_learning'], ['immich_postgres'], ['immich_redis']], { open: 'http://192.0.2.10:2283/' }],
    ['books', 'Kavita', 'Media', 'Books and comics.', [['kavita', '5000']], { open: 'http://192.0.2.10:5000/' }],
    ['vpn', 'Gluetun', 'Downloads', 'Sends downloads through a VPN.', [['gluetun', '8085']]],
    ['torrents', 'qBittorrent', 'Downloads', 'Downloads.', [['qbittorrent']], { open: 'http://192.0.2.10:8085/' }],
    ['indexers', 'Prowlarr', 'Downloads', 'Finds things for the three below.', [['prowlarr', '9696']], { open: 'http://192.0.2.10:9696/' }],
    ['tv', 'Sonarr', 'Downloads', 'Keeps TV up to date.', [['sonarr', '8989']]],
    ['movies', 'Radarr', 'Downloads', 'Keeps films up to date.', [['radarr', '7878']]],
    ['music', 'Lidarr', 'Downloads', 'Keeps music up to date.', [['lidarr', '8686']]],
    ['notesdb', 'CouchDB', 'Notes and databases', 'Syncs notes between devices.', [['couchdb', '5984']]],
    ['notesync', 'Notes sync', 'Notes and databases', 'Copies notes between CouchDB and the assistant.', [['livesync-bridge']]],
    ['workdb', 'MongoDB', 'Notes and databases', 'The database for the work log.', [['mongodb', '27017']]],
    ['workdbui', 'mongo-express', 'Notes and databases', 'A web page for MongoDB.', [['mongo-express']], { off: 'It has no login, so it stays off.' }],
    ['files', 'Nextcloud', 'Files and places', 'Files. Hardly used now.', [['nextcloud', '8080'], ['nextcloud-db']], { open: 'http://192.0.2.10:8080/' }],
    ['places', 'OwnTracks', 'Files and places', 'Where the phone has been.', [['owntracks-recorder', '8083'], ['owntracks-frontend', '8084']]],
    ['metrics', 'Prometheus', 'Watching', 'Collects numbers from every machine.', [['prometheus', '9090']], { open: 'http://192.0.2.10:9090/' }],
    ['logs', 'Loki', 'Watching', 'Keeps logs from every machine.', [['loki', '3100']]],
    ['graphs', 'Grafana', 'Watching', 'Draws dashboards.', [['grafana', '3000']], { open: 'http://192.0.2.10:3000/' }],
    ['alerts', 'Alertmanager', 'Watching', 'Sends the worst problems to the phone.', [['alertmanager', '9093']]],
    ['collector', 'Alloy', 'Watching', 'Collects this machine\'s numbers and logs.', [['alloy']]],
    ['proxy', 'Nginx Proxy Manager', 'Running it', 'A reverse proxy, not used for anything yet.', [['nginx-proxy-manager', '80', '443', '81']]],
    ['containers', 'Portainer', 'Running it', 'Looks after containers on all three machines.', [['portainer', '9443'], ['portainer_agent', '9001']], { open: 'https://192.0.2.10:9443/' }],
    ['speech', 'Chatterbox', 'Running it', 'Text to speech.', [['chatterbox', '8010']], { off: 'Stopped since May. It needs a bigger graphics card.' }],
    ['container:atlas/quizzical_hopper_from_a_test', 'quizzical_hopper_from_a_test', 'Not described yet', '', [['quizzical_hopper_from_a_test']]],
  ]),
  ...on('atlas', 'agent', [
    ['pa', 'Assistant', 'Agents', 'Looks after the notes, on Telegram.', [['agent-pa']]],
    ['jobs', 'Job hunter', 'Agents', 'Finds jobs and drafts applications.', [['agent-jobs']]],
    ['warden', 'Warden', 'Agents', 'Watches the homelab and reports every morning.', [['agent-warden']]],
    ['developer', 'Developer', 'Agents', 'Writes changes to the homelab as pull requests.', [['agent-developer']]],
    ['maths', 'Maths tutor', 'Agents', 'Works on maths notes.', [['agent-maths']]],
    ['hub', 'Agent hub', 'Agents', 'Passes messages between agents.', [['agent-hub', '8790']], { kind: 'service' }],
  ]),
  ...on('brook', 'service', [
    ['wireguard', 'WireGuard', 'Network', 'The way in when away from home.', null],
    ['dns', 'Pi-hole', 'Network', 'DNS and ad blocking.', [['pihole', '53', '80', '443']], { open: 'http://192.0.2.20/admin' }],
    ['home', 'Glance', 'Small apps', 'The homepage.', [['glance', '3001']], { open: 'http://192.0.2.20:3001/' }],
    ['rss', 'FreshRSS', 'Small apps', 'News.', [['freshrss', '8090']], { open: 'http://192.0.2.20:8090/' }],
    ['worklog', 'Work log bot', 'Small apps', 'Logs work, on Telegram.', [['worklog-bot']]],
    ['memos', 'Memos', 'Small apps', 'Quick notes.', [['memos', '5230']], { off: 'Replaced by the assistant.' }],
    ['brooklogs', 'Log and metric senders', 'Watching', 'Sends this machine\'s logs and numbers.', [['promtail'], ['cadvisor', '8080']]],
  ]),
  ...on('cedar', 'service', [
    ['tunnel', 'Cloudflare tunnel', 'Website', 'Lets two things be reached from outside.', null],
    ['web', 'Website', 'Website', 'The public website.', null, { open: 'https://www.example.com/' }],
    ['webapi', 'Website backend', 'Website', 'Answers the website\'s forms.', null],
    ['backup', 'Nightly backup', 'Website', 'Copies the website\'s database at 02:00.', null],
    ['cedarlogs', 'Log and metric senders', 'Watching', 'Sends this machine\'s logs and numbers.', [['promtail'], ['cadvisor', '8081']]],
  ]),
  ...on('outside', 'outside', [
    ['phone', 'Phone and laptop', 'People', 'Away from home.', null],
    ['visitors', 'Visitors', 'People', 'Anyone on the internet.', null],
    ['cloudflare', 'Cloudflare', 'Services', 'Carries public traffic to the tunnel.', null],
    ['duckdns', 'DuckDNS', 'Services', 'Gives home a name that follows its address.', null],
    ['telegram', 'Telegram', 'Services', 'Chat.', null],
    ['github', 'GitHub', 'Services', 'Where the code lives.', null],
    ['claude', 'Claude', 'Services', 'The model behind the agents.', null],
    ['vpnco', 'VPN company', 'Services', 'The far end of the download VPN.', null],
  ]),
]

const pairs = (kind, text) => text.trim().split('\n').map((line) => {
  const [ends, about = ''] = line.split('|').map((s) => s.trim())
  const [from, to] = ends.split(' ')
  return { from, to, kind, about }
})

const links = [
  ...pairs('relies', `
    torrents vpn | Sends its traffic through the VPN.
    vpn vpnco | The other end of the VPN.
    tv torrents | Hands it what to download.
    movies torrents | Hands it what to download.
    music torrents | Hands it what to download.
    tv indexers | Asks where to find things.
    movies indexers | Asks where to find things.
    music indexers | Asks where to find things.
    notesync notesdb | Copies notes to and from it.
    pa notesync | Reads the notes from it.
    workdbui workdb | Shows what's in it.
    worklog workdb | Keeps the log there.
    graphs metrics | Draws its numbers.
    graphs logs | Shows its logs.
    alerts metrics | Told what to send by it.
    metrics collector | Gets this machine's numbers from it.
    logs collector | Gets this machine's logs from it.
    warden metrics | Reads its numbers.
    warden logs | Reads its logs.
    pa hub | Messages other agents through it.
    jobs hub | Messages other agents through it.
    warden hub | Messages other agents through it.
    developer hub | Messages other agents through it.
    pa claude | Thinks with it.
    jobs claude | Thinks with it.
    warden claude | Thinks with it.
    developer claude | Thinks with it.
    maths claude | Thinks with it.
    pa telegram | How it's talked to.
    jobs telegram | How it's talked to.
    warden telegram | How it's talked to.
    developer telegram | How it's talked to.
    worklog telegram | How it's talked to.
    developer github | Where its pull requests go.
    tunnel cloudflare | The other end of the tunnel.
    web webapi | Sends its forms there.
    backup webapi | Copies its database.
    wireguard duckdns | How the phone finds home.
    cedarlogs logs | Sends logs there.
    brooklogs logs | Sends logs there.`),
  ...pairs('talks', `
    films tv | Told when something new arrives.
    films movies | Told when something new arrives.
    metrics brooklogs | Collects numbers from it.
    metrics cedarlogs | Collects numbers from it.
    metrics films | Collects its numbers.
    metrics photos | Collects its numbers.
    metrics dns | Collects its numbers.
    alerts telegram | Sends alerts there.
    home films | Shows whether it's up.
    home photos | Shows whether it's up.
    home rss | Shows the headlines.
    home graphs | Links to it.
    home dns | Shows how much it blocked.
    home metrics | Shows a few numbers.
    containers brook | Looks after its containers.
    containers cedar | Looks after its containers.
    pa jobs | Passes on what the calendar says.
    warden developer | Says what's out of date.
    pa warden | Asks how things are.
    pa rss | Reads the news.
    jobs notesdb | Files applications in the notes.
    maths github | Pushes notes there.
    web github | Deployed from there.
    dns cloudflare | Looks names up there.
    graphs photos | Reads its database size.
    places phone | Gets its position from it.
    phone telegram | Chats with the agents.
    warden containers | Asks what's running.
    files notesdb | Backs it up.
    worklog github | Links commits to work.`),
  ...pairs('public', `
    visitors cloudflare | Anyone can open the website.
    phone cloudflare | Notes sync from anywhere.
    cloudflare tunnel | Passes requests down the tunnel.
    tunnel web | www.example.com
    tunnel notesdb | notes.example.com, with a login.
    phone duckdns | Looks up home's address.
    phone wireguard | Joins the home network, with a key.`),
]

const down = {
  photos: [{ what: 'http /api/server/ping', state: 'down', detail: 'connection refused' }, { what: 'container immich_server', state: 'down', detail: 'not running' }],
  dns: [{ what: 'tcp 192.0.2.20:53', state: 'down', detail: 'no answer in 5 seconds' }],
}
const unknown = {
  maths: [{ what: 'agent maths', state: 'unknown', detail: 'nothing about it in the hub\'s log' }],
  webapi: [{ what: 'unit webapi.service', state: 'unknown', detail: 'Prometheus has no data for it' }],
}

function states() {
  const out = {}
  for (const m of machines) out[m.id] = { state: 'up', checks: [{ what: `reach ${m.address}`, state: 'up', detail: 'answered in 1 ms' }] }
  for (const n of nodes) {
    if (n.off) { out[n.id] = { state: 'off', checks: null }; continue } // Go sends null for an empty list
    if (n.on === 'outside') { out[n.id] = { state: 'unknown', checks: null }; continue }
    const checks = [...(down[n.id] || unknown[n.id] || [])]
    for (const c of n.containers) {
      const what = `container ${c.name}`
      if (!checks.some((k) => k.what === what) && !unknown[n.id]) checks.push({ what, state: 'up', detail: 'running' })
    }
    if (!checks.length) checks.push({ what: `unit ${n.id}.service`, state: 'up', detail: 'active' })
    const has = (s) => checks.some((c) => c.state === s)
    out[n.id] = { state: has('down') ? 'down' : has('up') ? 'up' : 'unknown', checks }
  }
  return out
}

const MARKUP = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>'

function logLines(node) {
  const names = node.containers.map((c) => c.name)
  if (!names.length) return []
  const texts = [
    'Starting up, version 1.4.2',
    'GET /api/server/ping 200 3ms',
    'Reindexing the library: 18204 of 18204 items done, 0 skipped, in /srv/photos/library/2026/a-very-long-folder-name-that-has-to-wrap/IMG_20261230_120000_HDR.jpg',
    '\u001b[33mwarning\u001b[0m the database took 2.4 seconds to answer',
    `upload rejected: filename ${MARKUP}`,
    'could not connect to the database, trying again in 5 seconds',
  ]
  const start = Date.now() - 100 * 1000
  return Array.from({ length: 100 }, (_, i) => ({
    at: new Date(start + i * 1000).toISOString(),
    container: names[i % names.length],
    text: i === 99 ? `fatal: giving up on the database, line ${i}. ${MARKUP}` : texts[i % texts.length],
  }))
}

module.exports = { map: { version: 'one', title: 'My homelab', machines, nodes, links }, states, logLines, MARKUP }
