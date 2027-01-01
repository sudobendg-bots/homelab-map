# Page tests

They open the page in a real browser, against a stand-in for the Go server with an invented homelab.

You need Node 22 and [Playwright](https://playwright.dev) with its Chromium, somewhere Node can find it:

```sh
npm install --no-save playwright && npx playwright install chromium
```

Run the tests from the repo root:

```sh
node --test web-test/page.test.cjs
```

To work on the page, run `node web-test/server.cjs` and open http://127.0.0.1:3902/. It reads the files in `web/` on every request, so a reload shows a change.
