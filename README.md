<div align="center">

<img src="src/images/icon.png" alt="Hermes Proxy" width="112" />

# Hermes Proxy

**See, filter, replay and rewrite every HTTP, HTTPS and WebSocket request your apps make.**

A free, open-source desktop intercepting proxy for debugging APIs, mobile apps, games and anything else that talks over HTTP.

[![CI](https://github.com/jp/Hermes-Proxy/actions/workflows/ci.yml/badge.svg)](https://github.com/jp/Hermes-Proxy/actions/workflows/ci.yml)
[![License: GPL v3](https://img.shields.io/badge/license-GPLv3-blue.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)
![Electron](https://img.shields.io/badge/built%20with-Electron%20%2B%20React-47848f)

<img src="docs/images/screenshot-traffic.png" alt="Hermes Proxy traffic view showing a list of captured requests and a pretty-printed JSON response" width="100%" />

</div>

## Why Hermes Proxy?

- **One click to start.** Open Chrome, Edge, Brave, Firefox and friends already routed through Hermes and trusting its certificate, without touching system proxy settings or certificate stores.
- **Everything in one place.** HTTP/1.1, HTTP/2, HTTPS (via a local CA) and WebSockets in a single live list.
- **Nothing goes missing silently.** Requests show up the moment they start. The ones that never get a response stay in the list with the reason: aborted by the client, closed by a rule, server unreachable, or TLS refused because the app does not trust the certificate or pins its own.
- **Find the needle fast.** Structured filters like `status:>=400 host:api.example.com -path:/health`, sortable columns, and one click to hide images, fonts and scripts.
- **Change what the app sees.** Rules can delay requests, rewrite headers, return a fake response or drop the connection, with no code changes in the app under test.
- **Replay and edit.** Re-send any request, or open it in an editor and change the URL, headers or body first.
- **Share what you found.** Export everything (or just a selection) as HAR, copy as cURL / fetch / PowerShell, or import someone else's HAR.
- **Local and private.** No account, no cloud. Traffic never leaves your machine.

## Tour

| | |
|---|---|
| ![Structured filtering](docs/images/screenshot-filter.png) | ![Waterfall chart](docs/images/screenshot-chart.png) |
| **Filter like a query language.** Combine method, status ranges, host wildcards, content type and negation. | **Waterfall chart.** See every request a page triggered, with send / wait / receive timings. |
| ![WebSocket messages](docs/images/screenshot-websocket.png) | ![Hex view of a binary body](docs/images/screenshot-hex.png) |
| **WebSocket frames.** Every message in and out, with direction, size and timestamp. | **Binary bodies.** gRPC, protobuf, images and other non-text payloads open in a hex view. |

![Rules editor](docs/images/screenshot-rules.png)

## Features

**Capture**
- Open a pre-configured browser (Chrome, Chrome Canary, Chromium, Edge, Brave, Vivaldi, Opera, Firefox) in its own profile, with no system changes
- HTTP, HTTPS and WebSocket interception through an [mockttp](https://github.com/httptoolkit/mockttp)-powered proxy
- Auto-generated local certificate authority, exportable from the Setup tab
- Listen on all interfaces to capture phones, tablets, VMs and other devices on your network (off by default: the proxy only accepts this computer until you turn it on)
- Pause / resume recording without stopping the proxy
- Requests are listed as soon as they start (pending), and stay listed when they fail: aborted by the client, closed by a rule, or answered by Hermes itself because the server could not be reached (that 502 is marked as not coming from the server)
- TLS handshakes a client gives up on are listed per host, with the likely cause: the client does not trust the Hermes CA, or it pins the server certificate. Repeated attempts share one row
- Configurable max captured body size

**Inspect**
- Live, virtualized traffic table that stays fast with thousands of requests
- Columns for time, method, status, host, path, query, content type, size and duration. Click to sort, right-click to show or hide; your layout is remembered.
- Request & response headers, query params, raw view, summary (caching, compression, sizes)
- Pretty-printed and syntax-highlighted JSON and HTML, hex dump for binary bodies
- Waterfall chart of a request and everything it triggered

**Act**
- Replay a request as-is, or edit URL/headers/body in a dedicated editor window
- Rules: match by method, host, URL and headers; then delay, override headers, override the whole response, or close the connection
- Create a rule straight from a captured request (right-click → *Add matching rule*)
- Copy as URL, cURL, fetch or PowerShell; copy response body; save body to file
- Export all or selected requests as HAR, import HAR files
- Delete individual requests or clear the whole session

**Analyse**
- Findings tab: passive security checks on everything captured, with nothing extra sent. Covers credentials over HTTP, mixed content, session cookie flags, CORS, missing or weak security headers and CSP, leaked API keys and private keys, JWT weaknesses (`alg: none`, no expiry, long lifetimes), tokens in URLs, guessable session identifiers, SQL errors, stack traces, framework debug pages and the Werkzeug debugger, system file contents (`/etc/passwd`), GraphQL introspection, exposed files (`.env`, `.git`, backups, actuator), directory listings and source maps. Issues are grouped per host and port
- Leads to test by hand: reflected parameters (XSS), redirects driven by a parameter (open redirect), authenticated requests addressing objects by ID (IDOR), admin and API docs endpoints, server errors
- Findings are grouped by check, host and subject (cookie, parameter, path template); open the affected requests in one click, mark issues reviewed, or copy a Markdown report
- Risk column in the traffic table, and `finding:` / `severity:` filter terms
- Hosts whose HTTPS could not be decrypted are reported as a finding, so that "no findings" for them reads as "not inspected" rather than "clean"

**Automate**
- `hermes` command-line client for scripts and AI agents: start the proxy without a window, run a command through it, list / inspect / wait for / replay requests, add rules, read findings. Passwords, tokens and cookies are shown as placeholders that a replay can still use. See [Command line](#command-line-for-scripts-and-ai-agents)

## Getting started

### Install

Prebuilt binaries for macOS, Windows and Linux are attached to each [GitHub release](https://github.com/jp/Hermes-Proxy/releases).

> [!NOTE]
> Release builds are not code-signed yet, so macOS Gatekeeper and Windows SmartScreen may refuse to open them. Until then, running from source (below) is the most reliable option.

### Run from source

Requires Node.js 20.19+ (22 LTS recommended).

```bash
git clone https://github.com/jp/Hermes-Proxy.git
cd Hermes-Proxy
npm install
npm run dev
```

### Open a browser through Hermes

The fastest way to start: click **Open browser** above the traffic list (or use the **Setup** tab) and pick one of the browsers Hermes found on your machine.

![Browser launcher in the Setup tab](docs/images/screenshot-setup.png)

The browser opens in a **dedicated profile** that already uses the proxy, so your everyday profile and system settings stay untouched. On first launch it opens `http://hermes.proxy`, a page served by Hermes that confirms HTTP and HTTPS interception are working.

- **Chrome, Edge, Brave, Chromium, Vivaldi, Opera**: HTTPS works immediately. Hermes tells the browser to trust its CA for that profile only (`--ignore-certificate-errors-spki-list`), so nothing is installed.
- **Firefox**: the landing page has a *Trust Hermes CA in this profile* button. Firefox asks once per profile.

Profiles are kept between launches (logins and cookies included) in Hermes' data folder under `browser-profiles/`. Browsers started by Hermes are closed when Hermes quits.

### Send traffic through it manually

Hermes listens on port `8000` by default. The exact address is shown at the top of the traffic list and in the **Setup** tab.

```bash
# A single command
curl -x http://127.0.0.1:8000 https://httpbin.org/get

# Most CLI tools and SDKs honor the standard proxy variables
export HTTP_PROXY=http://127.0.0.1:8000
export HTTPS_PROXY=http://127.0.0.1:8000

# Launch a desktop app with the proxy set (macOS)
HTTPS_PROXY=http://127.0.0.1:8000 open -a "Some App"
```

For browsers, set `127.0.0.1:8000` as the HTTP and HTTPS proxy in your system or browser network settings. For a phone or another machine, enable **Listen on all interfaces** in Setup (or start with `hermes start --lan`) and use this computer's LAN IP. Anything on that network can then use the proxy, so turn it off when you are done.

### Trust the certificate (HTTPS only)

To see HTTPS contents, clients must trust the Hermes CA. Export it from **Setup → Export CA certificate**, then:

| Platform | How to trust it |
|---|---|
| macOS | Double-click the `.cer`, then in Keychain Access set it to *Always Trust* |
| Windows | Double-click → *Install Certificate* → *Local Machine* → *Trusted Root Certification Authorities* |
| Linux | Copy to `/usr/local/share/ca-certificates/` and run `sudo update-ca-certificates` |
| iOS | AirDrop/email the file, install the profile, then enable it in *Settings → General → About → Certificate Trust Settings* |
| Android | *Settings → Security → Install a certificate → CA certificate* (apps must opt in to user CAs) |
| Node.js | `NODE_EXTRA_CA_CERTS=<CA location shown in Setup>` (that file is PEM; the exported `.cer` is DER) |

> [!WARNING]
> Anyone with this CA's private key can impersonate any HTTPS site to devices that trust it. The key stays in your user data folder. Remove the CA from devices you no longer test on.

## Filter syntax

Type in the filter bar at the bottom of the traffic list (<kbd>⌘/Ctrl</kbd>+<kbd>F</kbd>). All terms must match.

| Term | Matches |
|---|---|
| `checkout` | Free text across URL, status, headers and WebSocket payloads |
| `"two words"` | Quoted free text |
| `method:POST` | HTTP method (`WS` for WebSockets) |
| `status:404` · `status:5xx` · `status:>=400` | Exact status, class, or comparison (`>`, `>=`, `<`, `<=`) |
| `host:*.example.com` | Host, with `*` wildcards (substring match without them) |
| `path:/v2/cart` | Path and query string |
| `type:json` | Response content type |
| `finding:any` · `finding:cors` · `finding:jwt` | Requests with a security finding, by check id or category (`transport`, `cookies`, `cors`, `headers`, `secrets`, `tokens`, `disclosure`, `attack-surface`) |
| `severity:medium` | Requests with a finding of at least this severity (`high`, `medium`, `low`, `info`) |
| `state:failed` · `state:pending` · `state:complete` | Requests with no response from the server (aborted, closed by a rule, server unreachable, TLS refused by the client), still in flight, or complete |
| `-host:cdn.example.com` | Prefix any term with `-` to exclude it |

Example: `method:POST status:>=400 -host:telemetry` shows failed writes, ignoring telemetry.

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| <kbd>↑</kbd> / <kbd>↓</kbd> | Previous / next request |
| <kbd>Home</kbd> / <kbd>End</kbd>, <kbd>PgUp</kbd> / <kbd>PgDn</kbd> | Jump to first / last, page up / down |
| <kbd>Shift</kbd>/<kbd>⌘</kbd>/<kbd>Ctrl</kbd> + click | Select a range / toggle a request |
| <kbd>⌘/Ctrl</kbd>+<kbd>A</kbd> | Select all visible requests |
| <kbd>Delete</kbd> / <kbd>Backspace</kbd> | Delete selected requests |
| <kbd>Esc</kbd> | Clear the selection (or the filter, when it is focused) |
| <kbd>⌘/Ctrl</kbd>+<kbd>F</kbd> | Focus the filter (on the Findings tab, its search field) |
| <kbd>⌘/Ctrl</kbd>+<kbd>1</kbd> … <kbd>4</kbd> | Intercept / Findings / Setup / Rules |
| <kbd>⌘/Ctrl</kbd>+<kbd>Enter</kbd> | Replay the selected request (in a request editor: send the edited request) |
| <kbd>Shift</kbd>+<kbd>⌘/Ctrl</kbd>+<kbd>Enter</kbd> | Edit and replay in a new window |
| <kbd>Shift</kbd>+<kbd>⌘/Ctrl</kbd>+<kbd>C</kbd> / <kbd>Alt</kbd>+<kbd>⌘/Ctrl</kbd>+<kbd>C</kbd> | Copy the URL / copy as cURL |
| <kbd>⌘/Ctrl</kbd>+<kbd>E</kbd> | Pause / resume capture |
| <kbd>⌘/Ctrl</kbd>+<kbd>K</kbd> | Clear traffic |
| <kbd>⌘/Ctrl</kbd>+<kbd>O</kbd> / <kbd>⌘/Ctrl</kbd>+<kbd>S</kbd> / <kbd>Shift</kbd>+<kbd>⌘/Ctrl</kbd>+<kbd>S</kbd> | Import a HAR file / export all traffic as HAR / export the selection |
| <kbd>⌘/Ctrl</kbd>+<kbd>N</kbd> | New rule |
| <kbd>⌘/Ctrl</kbd>+<kbd>,</kbd> | Settings (the Setup tab) |

The same actions are in the application menu (File, Edit, View, Capture, Request), which also opens a browser through Hermes and copies a request as `fetch` or PowerShell. Request items are greyed out when nothing they apply to is selected.

## Rules

Rules are checked top to bottom and the **first enabled rule that matches** is applied. A rule matches when **all** its conditions match (each list matches if **any** entry is a case-insensitive substring):

- **Methods**: e.g. `POST` (leave empty for any)
- **Hosts**: e.g. `api.example.com`
- **URL contains**: e.g. `/v2/checkout`
- **Header matchers**: name and/or value substrings

Actions: **Wait before continuing** (add latency), **Override headers**, **Override response** (status, headers, body), or **Close connection**. Rules are saved automatically and can be exported/imported as JSON to share with your team.

## Command line (for scripts and AI agents)

`hermes` drives a running Hermes Proxy from a terminal. It is meant for scripts and for coding agents (Claude Code, Codex, Cursor...): output is compact by default, every command takes `--json`, and bodies are only sent when asked for.

From a source checkout:

```bash
npm install && npm run electron:build
npm link            # puts `hermes` on your PATH (or call ./bin/hermes.js directly)
```

A typical loop:

```bash
hermes start                                  # proxy in the background, no window, this computer only (uses the open app if there is one)
hermes run -- curl https://api.example.com/v2/cart     # proxy + CA variables set for that command only
# hermes: 1 request captured: api.example.com (1).            <- report on stderr; --quiet turns it off
eval "$(hermes env)"                          # ...or for the whole shell

hermes requests host:api.example.com --no-static --since 5m
# 66b49a5d 11:05:11 200 POST https://api.example.com/v2/cart  [application/json, 371B, 68ms]

hermes request 66b49a5d                       # headers, bodies (first 4000 characters), findings; secrets as {{secret:N}}
hermes request 66b49a5d --response-body | jq .   # the full body, nothing else
hermes replay 66b49a5d --body '{"qty":2}'     # sent with the captured cookies and tokens, which are never printed

hermes wait method:POST path:/v2/checkout --timeout 60   # blocks until it happens; exit code 124 on timeout
hermes rules add --host api.example.com --url /v2/cart --respond 500 --respond-body '{"error":"boom"}'
hermes findings --severity medium
hermes export session.har status:>=400
hermes stop
```

Filters use the same [syntax](#filter-syntax) as the app, as plain arguments. `hermes --help` lists every command, `hermes rules --help` the rule options and `hermes page --help` the browser commands. Exit codes: `0` ok, `1` error, `2` usage, `3` Hermes Proxy is not running, `4` wait blocked by a TLS refusal, `124` wait timed out. `hermes run` exits with the command's own code.

#### Drive a browser

`hermes page` drives a Chromium-family browser (Chrome, Chromium, Edge, Brave…) through the proxy: no window, its own profile, and no debugging port (Hermes talks to it over a private pipe). Each command waits for the page to finish reacting, then lists the requests the action caused, with the ids that `hermes request` and `hermes replay` take.

```bash
hermes page open https://shop.example/products
# page: Products - https://shop.example/products
# requests (2, 14 static not listed):
#   9704c388 200 GET  https://shop.example/products  [document, text/html, 14.4kB]
#   c149ed48 200 POST https://shop.example/graphql   [fetch, application/json, 2.5kB]

hermes page snapshot                  # headings, links, buttons and fields, one a line, with refs
# [e12] input text "Search" name=q
# [e13] button "Search"
hermes page fill e12 "desk lamp" --enter
hermes page click "text=Next"         # a ref, text=…, or a CSS selector
```

For scraping, the page is usually the wrong place to read the data: the request that carries it is. `hermes find` goes from a value on the screen to that request.

```bash
hermes find "12.99"
# c149ed48 11:35:47 200 POST https://shop.example/graphql  [application/json, 2.5kB, 272ms]
#     response: $.data.products[3].price
hermes request c149ed48 --response-body | jq '.data.products[] | {name, price}'
hermes replay c149ed48 --body-file page2.json --json      # the next page, without the browser
```

When the data is only in the HTML, `hermes page lists` proposes the repeated blocks and their parts, and `hermes page extract` returns them as JSON:

```bash
hermes page lists
# '#results > li.item'  24 rows, the first: "Desk lamp 12.99 View"
#     'f1=h3'  "Desk lamp"
#     'f2=span.price'  "12.99"
#     'f3=a@href'  "https://shop.example/p/1"
hermes page extract '#results > li.item' --field name=h3 --field price=span.price --field link=a@href
```

Also: `text`, `html`, `eval`, `screenshot`, `select`, `press`, `scroll`, `back`, `reload`, `wait`. `hermes page open <url> --show` opens the browser with a window, to watch it or to log in by hand; the profile keeps the session. `alert()` and `confirm()` boxes are accepted and reported, which is also how a reflected XSS shows itself. `hermes page --help` has the details and the limits (one page, no iframe content).

#### Map the attack surface, then probe it

`hermes surface` folds the capture into one line per endpoint, with the inputs each one takes (object ids in the path, query, form, JSON, GraphQL arguments), whether a value came back in the response, and what the passive checks already found. Endpoints with nothing to say are counted, not listed.

```bash
hermes surface host:shop.example
# shop.example  (17 endpoints)
#   008d712d GET  /post/{id}  3 requests, 200/404, text/html, auth  [info: idor-candidate]
#       path: {id}=1 (number, 3 values)
#   fe308598 POST /search  2 requests, 200, text/html, auth
#       form: query=lamp (text, reflected)
#   10 more with no input and no finding: GET /, GET /about, GET /blog, …
```

`hermes probe <id>` then sends that request again with a few payloads per input and reports only the inputs whose answer shows something: a database error from a quote, a true and a false condition that answer differently, markup reflected unescaped, `/etc/passwd` returned, a redirect to a given address, an evaluated expression, a shell command or a template expression run. About 15 requests per input, and a few lines back.

```bash
hermes scope add shop.example          # probes send attack payloads: only to hosts you may test
hermes probe 008d712d
# Probed GET https://shop.example/post/1: 1 input, 11 requests. As captured it answers 200, 7.7kB.
# [confirmed] path {id}: SQL error caused by a quote  (sql-error, request a4c5a9d8)
#     sent: 1'
#     sqlite3.OperationalError: unrecognized token: "'"
```

A host must be in scope before it can be probed (`hermes scope`); this computer always is. The payloads read and compute, none writes or deletes, and every request a probe sends is captured like any other. Not covered: what only shows by a delay or on another channel (blind injection, SSRF), stored payloads, access control. `hermes probe --help` has the list.

#### When nothing shows up

An empty list can mean three different things, and Hermes says which:

```bash
hermes run -- ./my-app
# hermes: no traffic from this command reached the proxy. Either it made no requests, or it does not use HTTP_PROXY / HTTPS_PROXY.

hermes run -- ./my-other-app
# hermes: 12 requests captured: cdn.example.com (12).
# hermes: TLS not decrypted for api.example.com: certificate rejected by the client (4 handshakes), nothing sent to it was captured.
#   Other HTTPS traffic was decrypted, so the Hermes CA is trusted by some client: the one behind these hosts probably uses its own trust store or pins certificates.
```

Requests are listed from the moment they start, so the status column of `hermes requests` can also read `...` (pending, no response yet), `ERR` (no response: aborted by the client, closed by a rule, server unreachable) or `TLS` (the client gave up on the handshake for that host). `state:pending` and `state:failed` filter on it, and `hermes request <id>` gives the full reason.

`hermes wait` returns once a matching request has its response, or has failed. It stops early with exit code `4` when the client refuses TLS for a host the filter names, instead of running into the timeout.

#### Secrets stay out of the output

What `hermes` prints usually ends up in a log, a CI transcript or the context of an AI agent, so credentials are replaced by placeholders:

```bash
hermes request 66b49a5d
# POST https://api.example.com/v2/cart?api_key={{secret:3}}
# authorization: Bearer {{secret:1}}
# cookie: session={{secret:2}}; theme=dark
# ...
# hermes: 3 secrets hidden as {{secret:N}}: "hermes replay" accepts the placeholders, --reveal shows the values.
```

- A value has the **same placeholder everywhere**: the token a login returned and the `Authorization` header of the next request both read `{{secret:1}}`, so a session can be followed without seeing it.
- **Replay puts the values back.** `hermes replay <id>` resends the captured credentials as they were, and placeholders work in `--url`, `-H` and `--body` (`hermes replay 66b49a5d -H "X-Api-Key: {{secret:3}}"`). Whoever drives the replay never has the value.
- `--reveal` prints the real values, on `requests`, `request`, `wait`, `replay`, `findings` and `export`. JSON answers carry a `secretsHidden` count (`log._secretsHidden` in a HAR) when something was replaced.
- Numbers are never reused, and placeholders stop working when the traffic they came from is cleared. Rules are saved to disk, so they take real values only.

Hidden: credentials in headers (`Authorization`, `Cookie`, `Set-Cookie`, API key and CSRF headers), fields named like credentials (`password`, `access_token`, `client_secret`...) in URLs, forms, JSON, XML and HTML, well-known token formats (JWT, private keys, AWS / GitHub / Slack / Stripe / Google / OpenAI / Anthropic keys), and any such value wherever else it shows up in the capture. This is a best effort, not a guarantee: a secret under an unusual name and in an unknown format is not recognised, and binary bodies are not looked into. It also guards against exposure by accident, not against a caller that wants the values: `--reveal` is one flag away, and a replay can send a secret to any URL. The app's own window always shows everything.

The CLI talks to the app over a Unix socket in `~/.hermes-proxy/` (a named pipe on Windows) that only your user can open. Nothing is exposed on the network, and `hermes start` makes the proxy itself listen on this computer only (`hermes start --lan` to accept other devices). Keep in mind that anything able to run `hermes` as you can read captured traffic, credentials included, with `--reveal`. With the app open, the CLI and the window show the same session: requests replayed or rules added from the command line appear in the UI.

To let an agent know about it, add a line such as this to your `CLAUDE.md` / `AGENTS.md`:

```
To inspect HTTP(S) traffic, use the `hermes` CLI (run `hermes --help` first). Start with `hermes start`, run the program under test with `hermes run -- <command>`, then `hermes requests` / `hermes request <id>`.
```

## Development

```bash
npm run dev            # Vite + Electron with hot reload
npm test               # Vitest in watch mode
npm run test:coverage  # One-off run with coverage
npm run build          # Build renderer and Electron main process
npm run dist -- --publish never   # Package binaries with electron-builder
```

Pushing a git tag builds macOS, Windows and Linux binaries in GitHub Actions.

### Project layout

```
electron/
  preload.js          IPC bridge exposed to the renderer as window.electronAPI
  src/main/           Main process: proxy (mockttp), CA, rules, HAR, replay, menus, control API
                      driver.ts, cdp.ts, page-script.ts: the browser behind `hermes page`
                      surface.ts, probe.ts, scope.ts: `hermes surface`, `probe` and `scope`
  src/cli.ts          The `hermes` command-line client (talks to the control API)
bin/hermes.js         Launcher for the CLI
src/
  features/traffic/   Traffic list, request/response inspector, request editor
  features/rules/     Rules editor
  features/setup/     Proxy settings and CA export
  utils/              Filtering, sorting, formatting and HTTP helpers
  __tests__/          Vitest + Testing Library tests
```

## Contributing

Bug reports, feature ideas and pull requests are welcome. Please open an [issue](https://github.com/jp/Hermes-Proxy/issues) first for larger changes so we can agree on the approach. Before sending a PR, make sure `npm run test:coverage` passes.

## License

[GPL-3.0](LICENSE)
