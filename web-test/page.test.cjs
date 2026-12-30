// What a person sees and does, in a real browser, against the stand-in server.
'use strict'
const { test, before, after, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const { start } = require('./server.cjs')

const LAPTOP = { width: 1440, height: 900 }
const PHONE = { width: 390, height: 844 }
const ALL = 'show=relies,talks,public,outside'

let browser
let cleanups = []
before(async () => { browser = await chromium.launch() })
after(() => browser.close())
afterEach(async () => { for (const f of cleanups) await f(); cleanups = [] })

// Opens the page. Any console error, exception or blocked resource fails the test.
async function open({ hash = '', size = LAPTOP, setup = () => {}, broken = false, clock } = {}) {
  const server = await start()
  setup(server.world)
  const context = await browser.newContext({ viewport: size, reducedMotion: 'reduce' })
  const page = await context.newPage()
  if (clock) await page.clock.install({ time: clock })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('console', (m) => { if (m.type() === 'error' && !(broken && /Failed to load resource/.test(m.text()))) errors.push(m.text()) })
  page.on('pageerror', (e) => errors.push(e.stack))
  cleanups.push(async () => { await context.close(); server.stop(); assert.deepEqual(errors, []) })
  await page.goto(server.url + hash)
  return { page, world: server.world, box: (id) => page.locator(`[id="box:${id}"]`), panel: page.locator('.panel') }
}

const kindsDrawn = (page) => page.evaluate(() => [...new Set([...document.querySelectorAll('.link')].map((l) => l.dataset.kind))].sort())
const noSideways = async (page) => assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), 'the page scrolls sideways')

test('the first view says what is down, and each name opens it', async () => {
  const { page, box, panel } = await open()
  await page.getByText('2 down: Immich, Pi-hole').waitFor()
  assert.match(await page.locator('.sub').textContent(), /38 up, 2 can't tell, 3 off on purpose\. Checked (just now|\d+ seconds ago)/)
  assert.deepEqual(await kindsDrawn(page), ['relies'])
  assert.equal(await box('telegram').count(), 0)
  assert.match(await box('dns').textContent(), /Pi-hole.*Down/)
  assert.match(await box('memos').textContent(), /Memos.*Off/)
  assert.match(await box('maths').textContent(), /Maths tutor.*Can't tell/)
  await page.locator('.headline').getByRole('link', { name: 'Pi-hole' }).click()
  assert.equal(await panel.getByRole('heading', { level: 2 }).textContent(), 'Pi-hole')
})

test('it says all is well only when everything is up', async () => {
  const { page, world } = await open({ setup: (w) => { w.every = 1; for (const s of Object.values(w.states)) if (s.state !== 'off') s.state = 'up' } })
  await page.getByText('All is well').waitFor()
  world.states.rss.state = 'unknown'
  await page.getByText('Nothing is down').waitFor()
  world.states.atlas.state = 'down'
  await page.getByText('1 down: Atlas').waitFor()
})

test('the three levels', async () => {
  const { page, box } = await open({ hash: '#level=1&show=relies,talks' })
  assert.match(await box('atlas').textContent(), /26 up.*1 down.*1 can't tell.*2 off on purpose.*Down: Immich/)
  assert.equal(await box('films').count(), 0)
  assert.ok((await page.locator('.count').allTextContents()).includes('2 rely on Atlas'))
  await box('cedar').click()
  assert.ok(await box('web').isVisible())
  assert.equal(await page.evaluate(() => document.activeElement.id), 'box:cedar')
  assert.doesNotMatch(await box('films').innerText(), /8096/)
  await page.getByRole('button', { name: 'Details' }).click()
  assert.match(await box('films').innerText(), /jellyfin[\s\S]*Ports 8096[\s\S]*Networks films_default[\s\S]*Storage \/srv\/films/)
  await page.goBack()
  await page.goBack()
  assert.equal(await page.getByRole('button', { name: 'Machines' }).getAttribute('aria-pressed'), 'true')
})

test('the toggles, and a way in that shows even with the outside world hidden', async () => {
  const { page, box } = await open()
  await page.getByLabel('Relies on').uncheck()
  await page.getByLabel('Reachable from outside').check()
  assert.deepEqual(await kindsDrawn(page), ['public'])
  assert.equal(await page.getByLabel('Outside world').isChecked(), false)
  assert.ok(await box('cloudflare').isVisible())
  assert.equal(await box('github').count(), 0) // it isn't on a way in
  await page.getByLabel('Talks to').check()
  await page.getByLabel('Outside world').check()
  assert.ok(await box('github').isVisible())
  assert.doesNotMatch(await box('github').textContent(), /tell|Up/) // nothing checks it
  const url = page.url()
  await page.goto('about:blank')
  await page.goto(url)
  assert.ok(await page.getByLabel('Talks to').isChecked())
  assert.deepEqual(await kindsDrawn(page), ['public', 'talks'])
})

test('choosing something shows its links whatever the toggles say, and dims the rest', async () => {
  const { page, box, panel } = await open({ hash: '#show=' })
  await box('pa').click()
  const lit = await page.locator('.link[data-lit=true]').evaluateAll((ls) => ls.map((l) => `${l.dataset.from} ${l.dataset.to}`).sort())
  assert.deepEqual(lit, ['pa claude', 'pa hub', 'pa jobs', 'pa notesync', 'pa rss', 'pa telegram', 'pa warden'])
  assert.ok(await box('telegram').isVisible())
  const opacity = (id) => box(id).evaluate((el) => Number(getComputedStyle(el).opacity))
  assert.equal(await opacity('rss'), 1)
  assert.ok(await opacity('films') < 0.5)
  await panel.getByRole('link', { name: 'Notes sync' }).click()
  assert.match(await panel.innerText(), /Relies on\s+CouchDB[\s\S]*Relied on by\s+Assistant/)
  await page.goBack()
  assert.equal(await panel.getByRole('heading', { level: 2 }).textContent(), 'Assistant')
})

test('the panel says what a thing is and how it is reached', async () => {
  const { page, panel } = await open({ hash: '#sel=notesdb' })
  const text = await panel.innerText()
  assert.match(text, /Service on Atlas/)
  assert.match(text, /container couchdb running/)
  assert.match(text, /Phone and laptop\s+to\s+Cloudflare\s+to\s+Cloudflare tunnel[\s\S]{0,12}to CouchDB/)
  assert.match(text, /5984/)
  assert.equal(await page.locator('#log').count(), 0)
  await panel.getByRole('button', { name: 'Show logs' }).click()
  await page.locator('#log').waitFor()
})

test('only web addresses become links to open', async () => {
  const { page, panel } = await open({ hash: '#sel=films', setup: (w) => { w.map.nodes.find((n) => n.id === 'rss').open = 'javascript:alert(1)' } })
  const link = panel.getByRole('link', { name: 'Open Jellyfin' })
  assert.equal(await link.getAttribute('href'), 'http://192.0.2.10:8096/')
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer')
  await page.locator('[id="box:rss"]').click()
  assert.equal(await panel.getByRole('link', { name: /^Open/ }).count(), 0)
})

test('when something is down its logs load at once, come first, and stay text', async () => {
  const { page, world, box, panel } = await open()
  await box('photos').click()
  await page.locator('#log').waitFor()
  assert.deepEqual(world.asked.filter((a) => a.includes('logs')), ['/api/logs?node=photos'])
  assert.match(await panel.locator('.verdict').textContent(), /Down.*connection refused/)
  assert.equal(await panel.locator('h3').first().textContent(), 'Latest logs')
  const last = page.locator('#log p').last()
  assert.match(await last.textContent(), /\d\d:\d\d:\d\d immich_\w+ fatal: .*<img src=x onerror=/)
  assert.ok(await page.evaluate(() => { const l = document.getElementById('log'); return l.scrollHeight - l.scrollTop - l.clientHeight < 2 }), 'not at the newest line')
  assert.equal(await page.locator('#log img, #log script').count(), 0)
  assert.equal(await page.evaluate(() => window.pwned), undefined)
  assert.doesNotMatch(await page.locator('#log').textContent(), /\u001b|\[33m/)
  world.states.photos.checks = null
  await panel.getByRole('button', { name: 'Refresh' }).click()
  await page.waitForFunction(() => document.querySelector('.logs button').textContent === 'Refresh')
  assert.equal(world.asked.filter((a) => a.includes('logs')).length, 2)
})

test('logs that cannot be had say why', async () => {
  const { panel } = await open({ hash: '#sel=photos', broken: true, setup: (w) => { w.logsError = 'Loki is unreachable' } })
  await panel.getByText("Can't get the logs: Loki is unreachable.").waitFor()
})

test('Escape and Close shut the panel and give focus back', async () => {
  const { page, box, panel } = await open()
  await box('films').focus()
  await page.keyboard.press('Enter')
  assert.equal(await page.evaluate(() => document.activeElement.id), 'panel-title')
  await page.keyboard.press('Escape')
  assert.equal(await panel.count(), 0)
  assert.equal(await page.evaluate(() => document.activeElement.id), 'box:films')
  await page.keyboard.press('Enter')
  await panel.getByRole('button', { name: 'Close' }).click()
  assert.equal(await page.evaluate(() => document.activeElement.id), 'box:films')
})

test('a new round of checks keeps the panel, focus and scroll', async () => {
  const { page, world, box, panel } = await open({ hash: '#sel=photos', setup: (w) => { w.every = 1 } })
  await page.locator('#log').waitFor()
  await page.evaluate(() => { document.getElementById('log').scrollTop = 40; scrollTo(0, 120) })
  await panel.getByRole('button', { name: 'Refresh' }).focus()
  world.states.rss.state = 'down'
  await page.getByText('3 down:').waitFor()
  assert.deepEqual(await page.evaluate(() => [document.getElementById('log').scrollTop, scrollY, document.activeElement.textContent]), [40, 120, 'Refresh'])
  assert.match(await box('rss').textContent(), /Down/)
})

test('old data stops it claiming anything is healthy', async () => {
  const { page } = await open({ setup: (w) => { w.age = 630 } })
  await page.getByText("Can't tell what's healthy").waitFor()
  assert.match(await page.locator('.sub').textContent(), /last checked anything 10 minutes ago/)
  await page.locator('[id="box:films"]').click()
  assert.match(await page.locator('.panel').innerText(), /Can't tell[\s\S]*Last results/)
  assert.equal(await page.locator('[data-state=up], [data-state=down]').count(), 0)
})

test('so does a server that stops answering, until it answers again', async () => {
  const { page, world } = await open({ broken: true, setup: (w) => { w.every = 1 } })
  await page.getByText('2 down:').waitFor()
  world.broken = true
  await page.getByText("The map's server isn't answering.").waitFor()
  assert.equal(await page.locator('.box[data-state=up]').count(), 0)
  world.broken = false
  await page.getByText('2 down:').waitFor({ timeout: 13000 })
})

test('a server that never answered, and one still on its first checks', async () => {
  const dead = await open({ broken: true, setup: (w) => { w.broken = true } })
  await dead.page.getByText("Can't load the map").waitFor()
  const fresh = await open({ setup: (w) => { w.age = null } })
  await fresh.page.getByText('Running the first checks').waitFor()
  assert.equal(await fresh.page.locator('.box[data-state=up]').count(), 0)
})

test("this device's clock being wrong changes nothing", async () => {
  const { page } = await open({ clock: new Date(Date.now() - 3 * 3600 * 1000) })
  await page.getByText(/Checked (just now|\d+ seconds ago)/).waitFor()
})

for (const [name, size] of [['laptop', LAPTOP], ['small laptop', { width: 1280, height: 720 }], ['tablet', { width: 820, height: 1100 }], ['phone', PHONE]]) {
  test(`with everything on, each link is drawn and none crosses a box (${name})`, async () => {
    const { page, world } = await open({ hash: '#' + ALL, size })
    for (const level of [2, 3]) {
      if (level === 3) await page.getByRole('button', { name: 'Details' }).click()
      await page.locator('.link').first().waitFor({ state: 'attached' })
      await noSideways(page)
      const { drawn, crossings } = await page.evaluate(() => {
        const base = document.getElementById('canvas').getBoundingClientRect()
        const boxes = [...document.querySelectorAll('.box')].map((el) => { const r = el.getBoundingClientRect(); return { id: el.dataset.box, l: r.left - base.left + 1, r: r.right - base.left - 1, t: r.top - base.top + 1, b: r.bottom - base.top - 1 } })
        const links = [...document.querySelectorAll('.link')]
        const crossings = new Set()
        for (const link of links) for (let d = 0, end = link.getTotalLength(); d <= end; d += 5) {
          const p = link.getPointAtLength(d)
          const hit = boxes.find((b) => p.x > b.l && p.x < b.r && p.y > b.t && p.y < b.b)
          if (hit) crossings.add(`${link.dataset.from} to ${link.dataset.to} crosses ${hit.id}`)
        }
        return { drawn: links.length, crossings: [...crossings] }
      })
      assert.equal(drawn, world.map.links.length)
      assert.deepEqual(crossings, [])
    }
  })
}

for (const [name, size] of [['laptop', LAPTOP], ['phone', PHONE]]) {
  test(`the labels between machines can all be read (${name})`, async () => {
    const { page } = await open({ size, hash: '#level=1&' + ALL })
    await page.locator('.count').first().waitFor({ state: 'attached' })
    const hiddenLabels = await page.evaluate(() => {
      const rect = (el) => el.getBoundingClientRect()
      const labels = [...document.querySelectorAll('.count')]
      const covers = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 4
      return labels.filter((l) => rect(l).left < 0 || rect(l).right > innerWidth ||
        [...document.querySelectorAll('.box'), ...labels].some((o) => o !== l && covers(rect(l), rect(o)))).map((l) => l.textContent)
    })
    assert.deepEqual(hiddenLabels, [])
  })
}

// A window being resized or minimised can leave the map with no width at all. That once hung the tab.
test('a map squeezed to nothing recovers', async () => {
  const { page } = await open()
  await page.locator('.link').first().waitFor({ state: 'attached' })
  const count = () => page.locator('.link').count()
  const before = await count()
  const width = (w) => page.evaluate((w) => { document.getElementById('canvas').style.width = w }, w)
  await width('0')
  await page.waitForFunction(() => !document.querySelector('.link'))
  await width('')
  await page.waitForFunction(() => document.querySelector('.link'))
  assert.equal(await count(), before)
})

test('an answer that is cut off is a failure, not good news', async () => {
  const { page, world } = await open({ setup: (w) => { w.every = 1; w.replace['/api/map'] = '{"title": "My ho' } })
  await page.getByText("Can't load the map").waitFor()
  delete world.replace['/api/map']
  await page.getByText('2 down: Immich, Pi-hole').waitFor({ timeout: 15000 })
  world.replace['/api/logs'] = '{"lines": [{"at'
  await page.locator('.headline').getByRole('link', { name: 'Immich' }).click()
  await page.getByText("Can't get the logs: the answer was cut off.").waitFor()
})

test('health it cannot read is a failure, and polling carries on', async () => {
  const { page, world } = await open({ setup: (w) => { w.every = 1 } })
  await page.getByText('2 down').waitFor()
  for (const bad of ['{"at": "garbage", "every": 1, "states": {}}', '{"at": "2020-01-01T00:00:00Z", "states": {}}']) {
    world.replace['/api/health'] = bad
    await page.getByText("Can't tell what's healthy").waitFor()
    world.replace['/api/health'] = JSON.stringify({ at: new Date().toISOString(), map: 'one', every: 1, states: { photos: { state: 'down', checks: [null] } } })
    await page.getByText('1 down: Immich').waitFor({ timeout: 15000 })
  }
})

test('a server that comes back with another map shows it, even with the same things on it', async () => {
  const { page, world, box } = await open({ setup: (w) => { w.every = 1 } })
  await page.getByText('2 down').waitFor()
  world.map.version = 'two'
  world.map.nodes.find((n) => n.id === 'memos').off = ''
  world.states.memos = { state: 'down', checks: [] }
  await page.getByText('3 down').waitFor()
  assert.match(await box('memos').textContent(), /Down/)
})

test('it does not reassure when nothing is known', async () => {
  const { page } = await open({ setup: (w) => { for (const s of Object.values(w.states)) s.state = 'unknown' } })
  await page.getByText("Can't tell what's healthy").waitFor()
})

test('each outage, and each opening, gets fresh logs', async () => {
  const { page, world, panel } = await open({ setup: (w) => { w.every = 1 }, hash: '#sel=photos' })
  const asked = () => world.asked.filter((p) => p.startsWith('/api/logs')).length
  await panel.getByText('Latest logs').waitFor()
  await page.waitForFunction(() => document.getElementById('log'))
  assert.equal(asked(), 1)
  world.states.photos.state = 'up'
  await panel.getByText('Up', { exact: true }).first().waitFor()
  world.states.photos.state = 'down'
  await panel.getByText('Latest logs').waitFor()
  await page.waitForTimeout(300)
  assert.equal(asked(), 2)
  await page.keyboard.press('Escape')
  await page.locator('.headline').getByRole('link', { name: 'Immich' }).click()
  await page.waitForTimeout(300)
  assert.equal(asked(), 3)
})

test('following a link in the panel starts the next thing at its top', async () => {
  for (const size of [{ width: 1440, height: 600 }, PHONE]) {
    const { page, panel } = await open({ size, hash: '#sel=metrics' })
    await panel.waitFor()
    await page.evaluate(() => { document.getElementById('side').scrollTop = 9999 })
    await panel.getByRole('link').last().click()
    assert.equal(await page.evaluate(() => document.getElementById('side').scrollTop), 0)
  }
})

test('focus stays put when a new round of checks moves things', async () => {
  const { page, world, panel } = await open({ setup: (w) => { w.every = 1 } })
  const link = page.locator('.headline').getByRole('link', { name: 'Pi-hole' })
  await link.focus()
  world.states.photos.state = 'up'
  await page.getByText('1 down: Pi-hole').waitFor()
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Pi-hole')
  await page.goto(page.url() + '#sel=photos')
  await panel.getByRole('button', { name: 'Show logs' }).focus()
  world.states.photos.state = 'down'
  await panel.getByText('Latest logs').waitFor()
  assert.equal(await page.evaluate(() => document.activeElement.dataset.logs), 'photos')
})

test('long names fit a phone, and hide no links', async () => {
  const long = 'an_unreasonably_long_name_for_a_container_or_machine'
  const { page } = await open({ size: { width: 360, height: 640 }, hash: '#' + ALL, setup: (w) => {
    w.map.title = w.map.machines[0].name = w.map.nodes.find((n) => n.id === 'photos').name = long
  } })
  await page.getByText('2 down').waitFor()
  await noSideways(page)
  assert.equal(await page.locator('.link').count(), 77)
})

test('an empty map says so', async () => {
  const { page } = await open({ setup: (w) => { Object.assign(w.map, { machines: [], nodes: [], links: [] }); w.states = {} } })
  await page.getByText('Nothing is on the map yet').waitFor()
})

test('on a phone nothing overflows, targets are big enough, and the panel is a sheet', async () => {
  const { page, panel, box } = await open({ size: PHONE, hash: '#level=1&' + ALL })
  const small = () => page.evaluate(() => [...document.querySelectorAll('button, a, label')]
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width && (r.height < 43.5 || r.width < 43.5) }).map((el) => `${el.textContent} ${el.getBoundingClientRect().height}`))
  await box('atlas').waitFor()
  await noSideways(page)
  assert.deepEqual(await small(), [])
  await page.getByRole('button', { name: 'Services' }).click()
  await noSideways(page)
  assert.deepEqual(await small(), [])
  await box('warden').click()
  await noSideways(page)
  assert.deepEqual(await small(), [])
  const sheet = await page.locator('#side').boundingBox()
  assert.ok(Math.abs(sheet.y + sheet.height - PHONE.height) < 1 && sheet.width === PHONE.width)
  const chosen = await box('warden').boundingBox()
  assert.ok(chosen.y >= 0 && chosen.y + chosen.height <= sheet.y, 'the sheet covers what was chosen')
  assert.ok(await panel.isVisible())
})
