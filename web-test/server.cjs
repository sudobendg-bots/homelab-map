// A stand-in for the Go server, for working on the page and for its tests.
// `node web-test/server.cjs` serves it at http://127.0.0.1:3902/
'use strict'
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const fixture = require('./fixture.cjs')

const WEB = path.join(__dirname, '..', 'web')
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' }
// Exactly what the Go server sends, so anything the policy blocks breaks here too.
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

// `world` is what a test changes: health, whether the server answers, and so on.
function start(port = 0) {
  const world = {
    map: structuredClone(fixture.map),
    states: fixture.states(),
    every: 30,
    age: 4, // seconds since the last round of checks; null before the first
    broken: false, // hang up on every API call
    logsError: '',
    replace: {}, // API path to a body to send in place of the usual one, as text
    asked: [], // API paths, in order
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    res.setHeader('Content-Security-Policy', POLICY)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': TYPES['.json'] }); res.end(JSON.stringify(body)) }

    if (url.pathname.startsWith('/api/')) {
      world.asked.push(url.pathname + url.search)
      if (world.broken) return req.socket.destroy()
      if (url.pathname in world.replace) return res.end(world.replace[url.pathname])
      if (url.pathname === '/api/map') return json(200, world.map)
      if (url.pathname === '/api/health') {
        const at = world.age === null ? '' : new Date(Date.now() - world.age * 1000).toISOString()
        return json(200, { at, map: world.map.version, every: world.every, states: world.age === null ? {} : world.states })
      }
      if (url.pathname === '/api/logs') {
        const node = world.map.nodes.find((n) => n.id === url.searchParams.get('node'))
        if (!node) return json(404, { error: 'no such node' })
        if (world.logsError) return json(502, { error: world.logsError })
        return json(200, { lines: fixture.logLines(node) })
      }
    }
    const file = path.join(WEB, url.pathname === '/' ? 'index.html' : path.basename(url.pathname))
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found') }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'text/plain' })
    res.end(fs.readFileSync(file))
  })
  return new Promise((done) => server.listen(port, '127.0.0.1', () => done({
    world,
    url: `http://127.0.0.1:${server.address().port}/`,
    stop: () => { server.closeAllConnections(); server.close() },
  })))
}

module.exports = { start, POLICY }
if (require.main === module) start(3902).then(({ url }) => console.log(url))
