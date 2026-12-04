/**
 * `hermes`: command-line client for a running Hermes Proxy, built for scripts and AI agents.
 * Talks to the app's control API (see main/control.ts) over a local socket. Plain Node, no Electron.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { parseArgs } from 'util';
import type { CaptureSummary, EntryDetail, EntrySummary, RuleSpec } from './main/agent';
import { getControlDir, getControlLogPath, getControlSocketPath } from './main/control-path';
import type { Rule } from './main/types';
import { failureLabel } from '../../src/utils/capture';

export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_NOT_RUNNING = 3;
/** `wait` gave up: the client refuses TLS for the awaited host, so the request cannot be captured. */
export const EXIT_BLOCKED = 4;
export const EXIT_TIMEOUT = 124;

export class CliError extends Error {
  exitCode: number;

  constructor(message: string, exitCode = EXIT_ERROR) {
    super(message);
    this.exitCode = exitCode;
  }
}

export const HELP = `hermes - drive Hermes Proxy (HTTPS intercepting proxy) from the command line

Usage: hermes <command> [options]

Proxy
  start [--window] [--lan]   Start Hermes Proxy in the background (no window unless --window).
                             It only accepts this computer, unless --lan lets other devices use it
  stop                       Quit the running Hermes Proxy
  status                     Proxy address, CA certificate path, capture state
  env                        Print "export ..." lines that route a shell through the proxy
  run -- <command...>        Run a command through the proxy, then report what was captured
  browser [<id>]             List supported browsers, or open one through the proxy (for a person)

Page (a browser that Hermes drives through the proxy; see "hermes page --help")
  page open <url>            Open a page. Every page command reports the requests it caused
  page snapshot              The page in a few lines: headings, links, buttons, fields, with refs
  page click|fill|select|press|scroll|back|reload|wait   Act on it
  page text|html|extract|lists|eval|screenshot           Read it
  find <text> [filter]       Which captured request or response carries this text, and where

Testing (see "hermes probe --help")
  surface [filter]           Every endpoint captured, the inputs it takes, what is known about it
  probe <id>                 Send each input of a request again with test payloads, report what reacts
  scope [add|rm <host>]      The hosts "probe" may send payloads to

Traffic
  requests [filter]          List captured requests (most recent 50, oldest first)
  request <id>               Show one request: headers, bodies, findings
  wait [filter]              Block until a matching request has its response (or has failed)
  replay <id>                Send a captured request again, optionally modified
  findings [filter]          Passive security findings on captured traffic
  export [file] [filter]     Write captured traffic as HAR (stdout without a file)
  import <file.har>          Load a HAR file into the session
  clear [filter]             Delete captured requests (all of them without a filter)
  pause | resume             Stop / restart recording new requests

Rules (change traffic on the fly)
  rules                      List rules
  rules add <match> <action> Add a rule (see "hermes rules --help")
  rules rm <id> | clear      Remove one rule, or all
  rules enable|disable <id>  Turn a rule on or off

Common options
  --json                     Machine-readable output
  -f, --filter <expr>        Filter expression (same as extra arguments)
  --since <time>             Only requests since 30s / 5m / 2h ago, or an ISO date
  --no-static                Hide images, fonts, stylesheets, scripts and media
  -n, --limit <n>            How many requests to list (0 for all)
  --reveal                   Show secrets instead of {{secret:N}} placeholders (see below)

Filter expressions (space-separated terms, all must match)
  text  "two words"          Free text over method, URL, status and headers
  method:POST  status:404  status:4xx  status:>=400
  host:*.example.com  path:/api  type:json
  finding:any  finding:cors  severity:medium
  state:pending  state:failed  No response yet / no response at all (see below)
  -host:cdn.example.com      A leading "-" excludes

Request options
  request <id> --max-bytes <n>          Body preview size (default 4000, 0 for everything)
  request <id> --response-body          Only the full response body (pipe it to a file or jq)
  request <id> --request-body           Only the full request body
  request <id> --curl                   The request as a curl command
  wait --timeout <seconds> --count <n>  Defaults: 30 seconds, 1 request. Exits 124 on timeout,
                                        4 when the client refuses TLS for the awaited host
  run --quiet -- <command...>           No capture report after the command
  replay <id> [--method M] [--url U] [-H "Name: value"]... [--remove-header Name]...
              [--body <text> | --body-file <path>]
  findings --severity <level> [--markdown]

Typical loop
  hermes start && eval "$(hermes env)"   # or: hermes run -- curl https://example.com
  hermes requests host:example.com --no-static
  hermes request <id>
  hermes replay <id> -H "Authorization: Bearer other" --json

Requests are listed as soon as they start, so nothing goes missing silently. In the status column:
  ...   pending: no response yet
  ERR   failed: aborted by the client, closed by a rule, or the server could not be reached
  TLS   the client gave up on the TLS handshake for that host (it does not trust the Hermes CA, or
        pins the server certificate): its requests to that host were never seen
After "hermes run", a report on stderr says what was captured and what was not.

Secrets (passwords, tokens, API keys, session cookies) are shown as placeholders: {{secret:7}}.
A value has the same placeholder everywhere, so a token can be followed from the login that
returned it to the requests that send it. A number is never given to another value, and all of
them stop working when the traffic is cleared.
  replay <id> -H "Authorization: Bearer {{secret:7}}"   Hermes puts the value back: a request can
        be sent again with its credentials, changed or not, without them ever being printed.
        Placeholders work in --url, -H and --body. A replay without options resends them as captured.
  --reveal                   Prints the real values (requests, request, wait, replay, findings, export)
What is hidden: credentials in headers and cookies, fields named like credentials in URLs, forms,
JSON, XML and HTML, well-known token formats, and any such value wherever else it appears.
A secret under an unusual name, in a format Hermes does not know, can still show: treat the output
as sensitive. The app's own window always shows everything. Rules cannot use placeholders.

Request ids can be shortened to the 8 characters shown by "hermes requests".
Exit codes: 0 ok, 1 error, 2 usage, 3 Hermes Proxy is not running, 4 wait blocked by a TLS refusal,
124 wait timed out. "hermes run" exits with the command's own code.
`;

export const PAGE_HELP = `hermes page - drive a browser through the proxy

Hermes starts a Chromium-family browser without a window, in its own profile (logins are kept), and
sends everything it does through the proxy. Each command waits for the page to finish reacting, then
lists the requests the action caused, with the ids "hermes request" and "hermes replay" take.

  hermes page open <url> [--show] [--browser <id>]
                             --show: with a window, to watch or to log in by hand
  hermes page snapshot [<target>] [--text] [--max <n>]
                             Headings and what can be acted on, each with a ref (e12).
                             --text adds the text in between; <target> describes that part only
  hermes page click <target>
  hermes page fill <target> <text> [--enter]     Replaces what the field holds; {{secret:N}} works
  hermes page select <target> <option>           A <select>, by option text or value
  hermes page press <key>                        Enter, Tab, Escape, ArrowDown, PageDown, a letter…
  hermes page scroll [down|up|top|bottom|<target>]
  hermes page back | forward | reload
  hermes page wait [<target>]                    Until the element is there (and the page is quiet)
  hermes page text [<target>]                    The text a person would read
  hermes page html [<target>]
  hermes page lists                              Repeated blocks (cards, rows, results): a selector for
                                                 the rows and ready-made --field lines for their parts
  hermes page extract <rows> [--field <name>=<selector>[@<attr>]]... [--limit <n>]
                             One JSON object per row. Without --field: its text and first link.
                             "price=.price"  "link=a@href"  "id=@data-id" (attribute of the row itself)
  hermes page eval <javascript>                  Its value, as JSON (promises are awaited)
  hermes page screenshot <file.png> [--full]
  hermes page status | close

<target> is a ref from the last snapshot (e12), text=Sign in, or a CSS selector.
Options for all: --json, --timeout <seconds> (default 30), --reveal.

Scraping: prefer the API to the page
  hermes page open https://shop.example/products      # lists the fetch/XHR calls the page made
  hermes find "12.99"                                 # -> GET /api/products  response $.items[3].price
  hermes request <id> --response-body | jq '.items[] | {name, price}'
  hermes replay <id> --url "https://shop.example/api/products?page=2" --json
When the data is only in the HTML:
  hermes page lists                                   # proposes the rows selector and the fields
  hermes page extract "ul.results > li" --field name=h3 --field price=.price --field link=a@href
  hermes page click text=Next && hermes page extract …

Limits: one page at a time (a link that opens a new tab opens in place), no content of iframes,
Chromium-family browsers only. Dialogs (alert, confirm) are accepted and reported.
`;

export const PROBE_HELP = `hermes probe - find what reacts, without reading every response

  hermes surface [filter] [--all] [--json]
        One line per endpoint (method and path, numbers in the path folded into {id}), with the id of
        its latest request, then its inputs: where each is (query, form, json, graphql), a value seen,
        its kind, whether it came back in the response. Endpoints with findings and inputs come first;
        those with neither are counted, and listed with --all.

  hermes scope                 List the hosts that may be probed
  hermes scope add <host>      example.com (any port), example.com:8443, *.example.com
  hermes scope rm <host>
        A probe sends attack payloads. Add a host only if you are allowed to test it.
        This computer (localhost, 127.0.0.1) is always in scope.

  hermes probe <id> [--param <name>]... [--checks <list>] [--max-requests <n>] [--json]
        Sends the request again as captured (twice, to know what changes by itself), then once per
        input and payload, with the captured cookies and tokens. Reports only the inputs whose answer
        shows something, each with the id of the request that shows it.
        --param          Only these inputs (repeatable). Default: all of them
        --checks         Among: sqli, xss, traversal, redirect, eval, cmd, template. Default: all
        --max-requests   Default 200. About 15 requests per input

What it looks for
  sqli       a quote that causes a database error; a true and a false condition that answer differently
  xss        < > " ' coming back unescaped in an HTML page
  traversal  /etc/passwd returned, on inputs that look like a file name
  redirect   a Location header taken from the input, on inputs that look like an address
  eval       6007*7 coming back as 42049
  cmd        a shell printing the result of an echo
  template   {{6007*7}}, \${6007*7} or <%= 6007*7 %> coming back evaluated
Any payload that causes a 5xx or a stack trace the original did not have is reported as well.
"confirmed": the response shows it. "likely": inferred from two answers that differ.

Not covered: anything that only shows by its delay or on another channel (blind injection, SSRF),
stored payloads, access control. The payloads read and compute; none writes or deletes.
The requests a probe sends are captured like any other: "hermes request <id>" shows them.

  hermes surface host:shop.example
  hermes scope add shop.example
  hermes probe 9b3ee334 --param id
`;

export const RULES_HELP = `hermes rules - change matching traffic on the fly

  hermes rules [--json]             List rules
  hermes rules add <match> <action> [--name <name>]
  hermes rules rm <id>
  hermes rules clear
  hermes rules enable|disable <id>

Match (at least one; all given conditions must hold, values are substrings)
  --method <M>               Repeatable
  --host <text>              Repeatable (any of them)
  --url <text>               Repeatable (any of them)
  --header "Name: value"     Repeatable (all of them); request header

Action (exactly one)
  --delay <ms>               Delay the request
  --set-header "Name: value" Set a request header before it is forwarded (repeatable)
  --respond <status>         Answer without contacting the server, with
      --respond-header "Name: value" (repeatable)
      --respond-body <text> | --respond-body-file <path>
  --close                    Drop the connection

Examples
  hermes rules add --host api.example.com --url /v2/cart --respond 500 --respond-body '{"error":"boom"}'
  hermes rules add --host example.com --set-header "X-Debug: 1"
  hermes rules add --url /slow --delay 3000
`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  /** As is, without a line ending added: a body is piped to a file or to jq. */
  raw: (text: string) => void;
}

const defaultIo: Io = {
  out: (text) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`),
  err: (text) => process.stderr.write(text.endsWith('\n') ? text : `${text}\n`),
  raw: (text) => process.stdout.write(text),
};

// ---------------------------------------------------------------------------
// Control API client

export type ApiCall = (method: string, pathname: string, options?: { query?: Record<string, unknown>; body?: unknown }) => Promise<any>;

const NOT_RUNNING = 'Hermes Proxy is not running. Start it with "hermes start" (or open the app).';

export const callControlApi: ApiCall = (method, pathname, options = {}) =>
  new Promise((resolve, reject) => {
    const params = new URLSearchParams();
    Object.entries(options.query || {}).forEach(([key, value]) => {
      if (value === undefined || value === null || value === '' || value === false) return;
      params.set(key, value === true ? '1' : String(value));
    });
    const search = params.toString();
    const payload = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body));
    const req = http.request(
      {
        socketPath: getControlSocketPath(),
        method,
        path: `${pathname}${search ? `?${search}` : ''}`,
        headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          let data: any = null;
          try {
            data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            return reject(new CliError('Unexpected answer from Hermes Proxy.'));
          }
          if ((res.statusCode || 500) >= 400) return reject(new CliError(data?.error || `Request failed (${res.statusCode}).`));
          resolve(data);
        });
        res.on('error', reject);
      },
    );
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') return reject(new CliError(NOT_RUNNING, EXIT_NOT_RUNNING));
      reject(err);
    });
    if (payload) req.write(payload);
    req.end();
  });

// ---------------------------------------------------------------------------
// Formatting

const SHORT_ID_LENGTH = 8;
export const shortId = (id: string) => (id.length > SHORT_ID_LENGTH ? id.slice(-SHORT_ID_LENGTH) : id);

export const formatBytes = (bytes: number) => {
  if (!bytes) return '0B';
  if (bytes < 1000) return `${bytes}B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)}kB`;
  return `${(bytes / 1_000_000).toFixed(1)}MB`;
};

const formatClock = (iso: string | null) => {
  if (!iso) return '--:--:--';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, '0')).join(':');
};

const MAX_LIST_URL = 160;

const pluralize = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** The status when there is one, otherwise how far the exchange got. */
const statusColumn = (entry: Pick<EntrySummary, 'kind' | 'status' | 'state' | 'error'>) => {
  if (entry.kind === 'tls') return 'TLS';
  if (entry.status !== null && entry.status !== undefined) return String(entry.status);
  if (entry.state === 'pending') return '...';
  return entry.state === 'failed' || entry.error ? 'ERR' : '---';
};

export const formatSummaryLine = (entry: EntrySummary) => {
  const url = entry.url.length > MAX_LIST_URL ? `${entry.url.slice(0, MAX_LIST_URL - 1)}…` : entry.url;
  const parts = [shortId(entry.id), formatClock(entry.time), statusColumn(entry).padEnd(3), entry.method.padEnd(4), url];
  const extras: string[] = [];
  if (entry.kind === 'tls') {
    extras.push(pluralize(entry.attempts ?? 1, 'handshake'));
  } else if (entry.kind === 'websocket') {
    extras.push(`${entry.webSocketState || 'ws'}, ${entry.webSocketMessages ?? 0} msgs`);
  } else {
    if (entry.type) extras.push(entry.type);
    // No size before there is a response.
    if (entry.status !== null) extras.push(formatBytes(entry.responseSize));
    if (entry.durationMs !== null) extras.push(`${entry.durationMs}ms`);
  }
  if (entry.state === 'pending') extras.push('pending');
  // The list gets the short reason; "hermes request <id>" has the full sentence.
  if (entry.failure) extras.push(`failed: ${failureLabel(entry.failure)}`);
  else if (entry.error) extras.push(`error: ${entry.error}`);
  if (entry.severity) extras.push(`finding:${entry.severity}`);
  return `${parts.join(' ')}  [${extras.join(', ')}]`;
};

export interface SurfaceEndpointLine {
  site: string;
  method: string;
  path: string;
  requests: number;
  statuses: number[];
  type: string;
  authenticated: 'yes' | 'no' | 'mixed';
  params: Array<{ in: string; name: string; kind: string; example: string; values: number; reflected: boolean }>;
  severity: string | null;
  checks: string[];
  entryId: string;
}

/** Endpoints grouped by site. Those with no input and no finding take one line together, unless `all`. */
export const formatSurface = (endpoints: SurfaceEndpointLine[], all = false) => {
  const lines: string[] = [];
  const sites = new Map<string, SurfaceEndpointLine[]>();
  for (const endpoint of endpoints) sites.set(endpoint.site, [...(sites.get(endpoint.site) || []), endpoint]);
  sites.forEach((list, site) => {
    lines.push(`${site}  (${pluralize(list.length, 'endpoint')})`);
    const plain: SurfaceEndpointLine[] = [];
    for (const endpoint of list) {
      if (!all && !endpoint.params.length && !endpoint.checks.length) {
        plain.push(endpoint);
        continue;
      }
      const facts = [pluralize(endpoint.requests, 'request'), endpoint.statuses.join('/') || 'no status'];
      if (endpoint.type) facts.push(endpoint.type);
      if (endpoint.authenticated !== 'no') facts.push(endpoint.authenticated === 'yes' ? 'auth' : 'auth on some');
      const known = endpoint.checks.length ? `  [${endpoint.severity}: ${endpoint.checks.join(', ')}]` : '';
      lines.push(`  ${shortId(endpoint.entryId)} ${endpoint.method.padEnd(4)} ${endpoint.path}  ${facts.join(', ')}${known}`);
      const places = new Map<string, string[]>();
      for (const param of endpoint.params) {
        const notes = [param.kind];
        if (param.values > 1) notes.push(`${param.values} values`);
        if (param.reflected) notes.push('reflected');
        const shown = `${param.name}=${param.example} (${notes.join(', ')})`;
        places.set(param.in, [...(places.get(param.in) || []), shown]);
      }
      places.forEach((params, place) => lines.push(`      ${place}: ${params.join('  ')}`));
    }
    if (plain.length) {
      const paths = plain.slice(0, 8).map((endpoint) => `${endpoint.method} ${endpoint.path}`);
      lines.push(`  ${plain.length} more with no input and no finding: ${paths.join(', ')}${plain.length > 8 ? ', …' : ''}`);
    }
  });
  return lines.join('\n');
};

export interface ProbeReportView {
  target: { id: string; method: string; url: string };
  baseline: { status: number | null; size: number; stable: boolean };
  tried: string[];
  skipped: string[];
  requests: number;
  anomalies: Array<{ in: string; name: string; kind: string; title: string; confidence: string; payload: string; evidence: string; entryId: string }>;
  notes: string[];
  secretsHidden?: number;
}

export const formatProbeReport = (report: ProbeReportView) => {
  const lines = [
    `Probed ${report.target.method} ${report.target.url}: ${pluralize(report.tried.length, 'input')}, ${pluralize(report.requests, 'request')}. ` +
      `As captured it answers ${report.baseline.status ?? 'nothing'}, ${formatBytes(report.baseline.size)}.`,
  ];
  for (const anomaly of report.anomalies) {
    lines.push(`[${anomaly.confidence}] ${anomaly.in} ${anomaly.name}: ${anomaly.title}  (${anomaly.kind}, request ${shortId(anomaly.entryId)})`);
    lines.push(`    sent: ${anomaly.payload}`);
    lines.push(`    ${anomaly.evidence}`);
  }
  const reacted = new Set(report.anomalies.map((anomaly) => `${anomaly.in} ${anomaly.name}`));
  const quiet = report.tried.filter((input) => !reacted.has(input));
  if (quiet.length) lines.push(`Nothing unusual from: ${quiet.join(', ')}`);
  if (report.skipped.length) lines.push(`Not tried: ${report.skipped.join(', ')}`);
  lines.push(...report.notes);
  return lines.join('\n');
};

export interface PageRequestLine {
  id?: string;
  resource: string;
  method: string;
  url: string;
  status: number | null;
  type?: string;
  responseSize?: number;
  severity?: string;
  failed?: string;
}

export interface PageReport {
  page: { url: string; title: string };
  result: Record<string, any>;
  requests: PageRequestLine[];
  staticRequests: number;
  dialogs: Array<{ type: string; message: string }>;
  stillLoading: boolean;
  secretsHidden?: number;
}

/** What an action left behind: where the page is now, and the requests the action caused. */
export const formatPageReport = (report: PageReport) => {
  const lines = [`page: ${report.page.title ? `${report.page.title} - ` : ''}${report.page.url || '(no address)'}`];
  for (const dialog of report.dialogs) lines.push(`dialog: ${dialog.type} ${JSON.stringify(dialog.message)} (accepted)`);
  if (report.stillLoading) lines.push('The page was still loading when the time ran out: "hermes page wait" gives it more.');
  const furniture = report.staticRequests ? `${report.requests.length ? ', ' : ''}${report.staticRequests} static not listed` : '';
  if (!report.requests.length) {
    lines.push(report.staticRequests ? `requests: none but ${report.staticRequests} static` : 'requests: none');
    return lines.join('\n');
  }
  lines.push(`requests (${report.requests.length}${furniture}):`);
  for (const request of report.requests) {
    const url = request.url.length > MAX_LIST_URL ? `${request.url.slice(0, MAX_LIST_URL - 1)}…` : request.url;
    const extras = [request.resource.toLowerCase()];
    if (request.type) extras.push(request.type);
    if (request.id && request.status !== null) extras.push(formatBytes(request.responseSize || 0));
    if (request.failed) extras.push(`failed: ${request.failed}`);
    if (request.severity) extras.push(`finding:${request.severity}`);
    // No id: the browser answered from its cache, the proxy never saw the request.
    const id = request.id ? shortId(request.id) : '(cached)';
    lines.push(`  ${id.padEnd(SHORT_ID_LENGTH)} ${String(request.status ?? '---').padEnd(3)} ${request.method.padEnd(4)} ${url}  [${extras.join(', ')}]`);
  }
  return lines.join('\n');
};

export const formatSnapshot = (snapshot: { title: string; url: string; items: any[]; more: number; frames: number }) => {
  const quoted = (text: string) => JSON.stringify(text);
  const lines = [snapshot.title || '(no title)', snapshot.url];
  for (const item of snapshot.items) {
    if (item.kind === 'heading') {
      lines.push(`${'#'.repeat(Math.min(item.level || 1, 6))} ${item.name}`);
      continue;
    }
    if (item.kind === 'text') {
      lines.push(`  ${item.name}`);
      continue;
    }
    const parts = [`[${item.ref}]`, item.kind];
    if (item.type) parts.push(item.type);
    if (item.name) parts.push(quoted(item.name));
    if (item.field) parts.push(`name=${item.field}`);
    if (item.placeholder && item.placeholder !== item.name) parts.push(`placeholder=${quoted(item.placeholder)}`);
    if (item.value !== undefined) parts.push(`value=${quoted(item.value)}`);
    if (item.checked !== undefined) parts.push(item.checked ? 'checked' : 'unchecked');
    if (item.options) parts.push(`options: ${item.options.join(' | ')}`);
    if (item.href) parts.push(`-> ${item.href}`);
    if (item.disabled) parts.push('(disabled)');
    lines.push(parts.join(' '));
  }
  if (snapshot.more) lines.push(`… ${snapshot.more} more: "hermes page snapshot <target>" describes one part of the page, --max raises the limit.`);
  if (snapshot.frames) lines.push(`(${pluralize(snapshot.frames, 'frame')} on this page: their content is not described)`);
  return lines.join('\n');
};

const fieldArgument = (field: { selector: string; attr?: string }, index: number) =>
  `--field f${index + 1}=${field.selector}${field.attr ? `@${field.attr}` : ''}`;

export const formatLists = (blocks: Array<{ selector: string; count: number; sample: string; fields: Array<{ selector: string; attr?: string; sample: string }> }>) => {
  if (!blocks.length) return 'No repeated blocks on this page. "hermes page text" reads it as text.';
  const lines: string[] = [];
  for (const block of blocks) {
    lines.push(`${shellQuote(block.selector)}  ${pluralize(block.count, 'row')}, the first: ${JSON.stringify(block.sample)}`);
    block.fields.forEach((field, index) => lines.push(`    ${shellQuote(fieldArgument(field, index).slice('--field '.length))}  ${JSON.stringify(field.sample)}`));
  }
  lines.push('', 'Rows as JSON: hermes page extract <rows selector> --field <name>=<selector>[@<attr>] …');
  return lines.join('\n');
};

/** "price=.price", "link=a@href", "id=@data-id", "all=" (the row's own text). */
export const parseFieldSpec = (spec: string) => {
  const eq = spec.indexOf('=');
  if (eq <= 0) throw new CliError(`Invalid --field "${spec}". Use <name>=<selector>[@<attr>].`, EXIT_USAGE);
  const name = spec.slice(0, eq).trim();
  let selector = spec.slice(eq + 1).trim();
  let attr: string | undefined;
  // An attribute selector ([data-x@y]) is not an attribute to read: only a trailing @word is.
  const at = /@([\w:-]+)$/.exec(selector);
  if (at) {
    attr = at[1];
    selector = selector.slice(0, at.index).trim();
  }
  return { name, ...(selector ? { selector } : {}), ...(attr ? { attr } : {}) };
};

const formatHeaders = (headers: Record<string, unknown>) =>
  Object.entries(headers || {}).flatMap(([name, value]) =>
    (Array.isArray(value) ? value : [value]).map((item) => `${name}: ${item ?? ''}`),
  );

const formatBody = (label: string, body: EntryDetail['requestBody'], id: string, flag: string) => {
  if (!body.size && !body.text) return [];
  if (body.binary) return ['', `[${label} body: binary, ${formatBytes(body.size)}]`];
  const lines = ['', body.text || ''];
  if (body.truncated) {
    lines.push(`[${label} body truncated: ${formatBytes(body.size)} in total. Full body: hermes request ${shortId(id)} ${flag}]`);
  }
  return lines;
};

const formatFindings = (detail: EntryDetail) => {
  if (!detail.findings.length) return [];
  return [
    '',
    '--- findings',
    ...detail.findings.map(
      (finding) => `[${finding.severity}] ${finding.title}${finding.subject ? ` (${finding.subject})` : ''}: ${finding.evidence}`,
    ),
  ];
};

const MAX_REPORTED_FAILURES = 3;

/**
 * What "hermes run" says once the command has exited. The point is to never leave "no requests
 * listed" open to interpretation: nothing was sent, the proxy was bypassed, or TLS was refused.
 */
export const formatCaptureReport = (summary: CaptureSummary) => {
  const lines: string[] = [];
  const refused = summary.tlsFailures.filter((failure) => failure.certificateRefused);
  if (!summary.requests && !summary.tlsFailures.length) {
    return [
      'no traffic from this command reached the proxy. Either it made no requests, or it does not use HTTP_PROXY / HTTPS_PROXY.',
    ];
  }

  if (summary.requests) {
    const hosts = summary.hosts.map((host) => `${host.host} (${host.requests})`);
    const otherHosts = summary.requests - summary.hosts.reduce((total, host) => total + host.requests, 0);
    if (otherHosts > 0) hosts.push(`others (${otherHosts})`);
    const problems = [
      summary.failed ? `${summary.failed} failed` : '',
      summary.pending ? `${summary.pending} still pending` : '',
    ].filter(Boolean);
    lines.push(`${pluralize(summary.requests, 'request')} captured: ${hosts.join(', ')}${problems.length ? `. ${problems.join(', ')}` : ''}.`);
    for (const failure of summary.failures.slice(0, MAX_REPORTED_FAILURES)) {
      lines.push(`  failed ${shortId(failure.id)} ${failure.method} ${failure.url}: ${failureLabel(failure.failure) || failure.error}`);
    }
    if (summary.failed > MAX_REPORTED_FAILURES) lines.push(`  … ${summary.failed - MAX_REPORTED_FAILURES} more (hermes requests state:failed)`);
  } else {
    lines.push('no request was captured.');
  }

  for (const failure of summary.tlsFailures) {
    const captured = failure.requests
      ? `${pluralize(failure.requests, 'other request')} to it ${failure.requests === 1 ? 'was' : 'were'} captured`
      : 'nothing sent to it was captured';
    lines.push(`TLS not decrypted for ${failure.host}: ${failureLabel(failure.failure)} (${pluralize(failure.attempts, 'handshake')}), ${captured}.`);
  }
  if (refused.length) {
    lines.push(
      summary.decryptedTls
        ? '  Other HTTPS traffic was decrypted, so the Hermes CA is trusted by some client: the one behind these hosts probably uses its own trust store or pins certificates.'
        : '  No HTTPS traffic was decrypted: the client most likely does not trust the Hermes CA. "hermes env" lists the variables common runtimes read.',
    );
  }
  return lines;
};

export const formatDetail = (detail: EntryDetail) => {
  const lines = [
    `${detail.method} ${detail.url}`,
    `id: ${detail.id}   time: ${detail.time || '-'}   status: ${detail.status ?? '-'}` +
      `${detail.durationMs !== null ? `   duration: ${detail.durationMs}ms` : ''}`,
  ];
  if (detail.state === 'pending') lines.push(`state: pending (${detail.status === null ? 'no response yet' : 'response in progress'})`);
  if (detail.state === 'failed') {
    lines.push(`state: failed (${failureLabel(detail.failure) || 'no response'})${detail.kind === 'tls' ? `, ${pluralize(detail.attempts ?? 1, 'handshake')}` : ''}`);
  }
  if (detail.error) lines.push(`error: ${detail.error}`);
  if (detail.kind === 'tls') {
    // No request was ever seen: there is nothing else to show but the findings.
    lines.push(...formatFindings(detail));
    return lines.join('\n');
  }
  lines.push('', `--- request${detail.requestHttpVersion ? ` (${detail.requestHttpVersion})` : ''}`);
  lines.push(...formatHeaders(detail.requestHeaders));
  lines.push(...formatBody('request', detail.requestBody, detail.id, '--request-body'));
  lines.push('', `--- response ${detail.status ?? '(none)'}${detail.responseHttpVersion ? ` (${detail.responseHttpVersion})` : ''}`);
  lines.push(...formatHeaders(detail.responseHeaders));
  lines.push(...formatBody('response', detail.responseBody, detail.id, '--response-body'));
  const webSocket = (detail as { webSocket?: any }).webSocket;
  if (webSocket) {
    lines.push('', `--- websocket: ${webSocket.state || 'unknown'}, ${webSocket.messageCount} messages`);
    for (const message of webSocket.messages) {
      const arrow = message.direction === 'sent' ? '>' : '<';
      const content = message.binary ? `[binary, ${formatBytes(message.size)}]` : `${message.text}${message.truncated ? '…' : ''}`;
      lines.push(`${arrow} ${content}`);
    }
  }
  lines.push(...formatFindings(detail));
  return lines.join('\n');
};

/** The stderr line that says an answer is not the whole truth. Nothing to say when nothing was hidden. */
export const hiddenSecretsNote = (hidden: number | undefined, advice = '"hermes replay" accepts the placeholders, --reveal shows the values') =>
  hidden ? `hermes: ${pluralize(hidden, 'secret')} hidden as {{secret:N}}: ${advice}.` : '';

const describeRule = (rule: Rule) => {
  const match = [
    ...rule.match.methods.map((value) => `method=${value}`),
    ...rule.match.hosts.map((value) => `host~${value}`),
    ...rule.match.urls.map((value) => `url~${value}`),
    ...rule.match.headers.map((header) => `header ${header.name}~${header.value}`),
  ].join(' ');
  const action = (() => {
    switch (rule.actions.type) {
      case 'delay':
        return `delay ${rule.actions.delayMs}ms`;
      case 'overrideHeaders':
        return `set ${rule.actions.overrideHeaders.map((header) => `${header.name}: ${header.value}`).join(', ')}`;
      case 'overrideResponse':
        return `respond ${rule.actions.overrideResponse.statusCode} (${formatBytes(Buffer.byteLength(rule.actions.overrideResponse.body))} body)`;
      case 'close':
        return 'close connection';
      default:
        return 'no action';
    }
  })();
  return `${rule.id}  ${rule.enabled ? 'on ' : 'off'}  ${rule.name}: ${match || 'any request'} -> ${action}`;
};

const shellQuote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;

// ---------------------------------------------------------------------------
// Arguments

const FILTER_OPTIONS = {
  json: { type: 'boolean' },
  filter: { type: 'string', short: 'f' },
  since: { type: 'string' },
  'no-static': { type: 'boolean' },
  reveal: { type: 'boolean' },
} as const;

type OptionSpec = Record<string, { type: 'boolean' | 'string'; short?: string; multiple?: boolean }>;

/**
 * Parses a command's arguments. Negative filter terms ("-host:cdn.example.com") look like
 * options, so they are pulled out first and returned with the positionals.
 */
export const parseCommandArgs = (args: string[], options: OptionSpec) => {
  const negativeTerms: string[] = [];
  const rest = args.filter((arg) => {
    if (/^-[A-Za-z]+:/.test(arg)) {
      negativeTerms.push(arg);
      return false;
    }
    return true;
  });
  try {
    const parsed = parseArgs({ args: rest, options: { help: { type: 'boolean', short: 'h' }, ...options }, allowPositionals: true, strict: true });
    return { values: parsed.values as Record<string, any>, positionals: [...parsed.positionals, ...negativeTerms] };
  } catch (err) {
    throw new CliError(`${(err as Error).message}\nRun "hermes --help" for usage.`, EXIT_USAGE);
  }
};

// A positional containing spaces was quoted on the command line: keep it as one term.
const quoteTerm = (term: string) => (/\s/.test(term) && !term.includes('"') ? `"${term}"` : term);

export const buildFilter = (values: Record<string, any>, positionals: string[]) =>
  [values.filter, ...positionals.map(quoteTerm)].filter(Boolean).join(' ');

const toNumber = (value: string | undefined, name: string) => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new CliError(`Invalid --${name} "${value}".`, EXIT_USAGE);
  return parsed;
};

const parseHeaderArgs = (list: string[] | undefined, flag: string) =>
  (list || []).map((line) => {
    const colon = line.indexOf(':');
    if (colon <= 0) throw new CliError(`Invalid --${flag} "${line}". Use "Name: value".`, EXIT_USAGE);
    return { name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() };
  });

const readTextOption = (text: string | undefined, file: string | undefined, name: string) => {
  if (text !== undefined && file !== undefined) throw new CliError(`Use either --${name} or --${name}-file, not both.`, EXIT_USAGE);
  if (file === undefined) return text;
  try {
    return file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new CliError(`Could not read ${file}: ${(err as Error).message}`);
  }
};

// ---------------------------------------------------------------------------
// Starting the app

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const resolveAppLaunch = () => {
  // Compiled to <app>/electron/dist/electron/src/cli.js.
  const appRoot = path.resolve(__dirname, '..', '..', '..', '..');
  if (process.versions.electron) {
    // Running under the app's own binary (ELECTRON_RUN_AS_NODE): relaunch it as the app.
    return { command: process.execPath, args: __dirname.includes('app.asar') ? [] : [appRoot] };
  }
  try {
    // In plain Node, the electron package exports the path of its binary.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electronBinary = require('electron');
    if (typeof electronBinary === 'string') return { command: electronBinary, args: [appRoot] };
  } catch {
    // Fall through.
  }
  throw new CliError('Could not find Electron to start Hermes Proxy. Run "npm install" in the Hermes Proxy folder, or open the app yourself.');
};

/**
 * How the app is started for a script or an agent, possibly with nobody watching: no window unless
 * asked for, and other machines kept out unless asked in.
 */
export const launchFlags = (values: { window?: boolean; lan?: boolean }) => [
  ...(values.window ? [] : ['--headless']),
  values.lan ? '--lan' : '--local-only',
];

const startApp = async (api: ApiCall, io: Io, values: Record<string, any>) => {
  const running = await api('GET', '/status').catch(() => null);
  if (!running) {
    const { command, args } = resolveAppLaunch();
    fs.mkdirSync(getControlDir(), { recursive: true, mode: 0o700 });
    const logPath = getControlLogPath();
    const log = fs.openSync(logPath, 'a', 0o600);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    let exited: number | null | undefined;
    const child = spawn(command, [...args, ...launchFlags(values)], {
      detached: true,
      stdio: ['ignore', log, log],
      env,
    });
    child.on('exit', (code) => {
      exited = code;
    });
    child.on('error', () => {
      exited = -1;
    });
    child.unref();
    fs.closeSync(log);

    const deadline = Date.now() + 45_000;
    for (;;) {
      const status = await api('GET', '/status').catch(() => null);
      if (status?.ready) break;
      if (exited !== undefined) throw new CliError(`Hermes Proxy exited while starting (code ${exited}). See ${logPath}`);
      if (Date.now() > deadline) throw new CliError(`Hermes Proxy did not become ready in time. See ${logPath}`);
      await sleep(250);
    }
  }
  const status = await api('GET', '/status');
  if (values.json) return io.out(JSON.stringify({ ...status, alreadyRunning: Boolean(running) }, null, 2));
  const reach = status.lanHost ? `other devices: ${status.lanHost}:${status.proxyPort}` : 'this computer only';
  io.out(`${running ? 'Already running' : 'Started'}: proxy at ${status.proxyUrl} (${reach}), CA certificate at ${status.caCertPath}`);
  io.out('Route a shell through it with: eval "$(hermes env)"   or one command with: hermes run -- <command>');
  if (running && Boolean(status.lanHost) !== Boolean(values.lan)) {
    io.err(
      status.lanHost
        ? 'hermes: this instance was already running and accepts other devices on the network. For this computer only: "hermes stop", then "hermes start".'
        : 'hermes: this instance was already running for this computer only. For other devices: "hermes stop", then "hermes start --lan".',
    );
  }
};

/** How long the report waits for requests the command left in flight to end (they are aborted as it exits). */
const RUN_SETTLE_MS = 1000;

const runThroughProxy = async (api: ApiCall, io: Io, command: string[], options: { quiet?: boolean } = {}) => {
  if (!command.length) throw new CliError('Usage: hermes run [--quiet] -- <command> [args...]', EXIT_USAGE);
  const { env } = await api('GET', '/env');
  const startedAt = Date.now();
  const exitCode = await spawnThroughProxy(command, env);
  if (!options.quiet) {
    // The report must never change the outcome of the command.
    const summary: CaptureSummary | null = await api('GET', '/summary', {
      query: { since: startedAt, settleMs: RUN_SETTLE_MS },
    }).catch(() => null);
    if (summary) formatCaptureReport(summary).forEach((line) => io.err(line.startsWith(' ') ? line : `hermes: ${line}`));
  }
  return exitCode;
};

const spawnThroughProxy = (command: string[], env: Record<string, string>) =>
  new Promise<number>((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env: { ...process.env, ...env } });
    const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
    const onInt = forward('SIGINT');
    const onTerm = forward('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    const cleanup = () => {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
    };
    child.on('error', (err) => {
      cleanup();
      reject(new CliError(`Could not run ${command[0]}: ${err.message}`, 127));
    });
    child.on('exit', (code, signal) => {
      cleanup();
      resolve(code ?? (signal ? 128 : 1));
    });
  });

// ---------------------------------------------------------------------------
// Commands

const rulesCommand = async (api: ApiCall, io: Io, args: string[]) => {
  const sub = args[0] && !args[0].startsWith('-') ? args[0] : 'list';
  const { values, positionals } = parseCommandArgs(sub === 'list' && args[0] !== 'list' ? args : args.slice(1), {
    json: { type: 'boolean' },
    name: { type: 'string' },
    method: { type: 'string', multiple: true },
    host: { type: 'string', multiple: true },
    url: { type: 'string', multiple: true },
    header: { type: 'string', multiple: true },
    delay: { type: 'string' },
    'set-header': { type: 'string', multiple: true },
    respond: { type: 'string' },
    'respond-header': { type: 'string', multiple: true },
    'respond-body': { type: 'string' },
    'respond-body-file': { type: 'string' },
    close: { type: 'boolean' },
  });
  if (values.help) return io.out(RULES_HELP);

  switch (sub) {
    case 'list': {
      const { rules } = await api('GET', '/rules');
      if (values.json) return io.out(JSON.stringify(rules, null, 2));
      if (!rules.length) return io.out('No rules.');
      return rules.forEach((rule: Rule) => io.out(describeRule(rule)));
    }
    case 'add': {
      const respondBody = readTextOption(values['respond-body'], values['respond-body-file'], 'respond-body');
      if (values.respond === undefined && (respondBody !== undefined || values['respond-header'])) {
        throw new CliError('--respond-body and --respond-header need --respond <status>.', EXIT_USAGE);
      }
      const spec: RuleSpec = {
        name: values.name,
        methods: values.method,
        hosts: values.host,
        urls: values.url,
        headers: parseHeaderArgs(values.header, 'header'),
        delayMs: toNumber(values.delay, 'delay'),
        setHeaders: parseHeaderArgs(values['set-header'], 'set-header'),
        respond:
          values.respond !== undefined
            ? {
                statusCode: toNumber(values.respond, 'respond'),
                headers: parseHeaderArgs(values['respond-header'], 'respond-header'),
                body: respondBody,
              }
            : undefined,
        close: values.close,
      };
      const { rule } = await api('POST', '/rules', { body: spec });
      return io.out(values.json ? JSON.stringify(rule, null, 2) : `Added ${describeRule(rule)}`);
    }
    case 'rm':
    case 'remove':
    case 'enable':
    case 'disable': {
      if (!positionals[0]) throw new CliError(`Usage: hermes rules ${sub} <id>`, EXIT_USAGE);
      const target = `/rules/${encodeURIComponent(positionals[0])}`;
      if (sub === 'rm' || sub === 'remove') {
        const { removed } = await api('DELETE', target);
        return io.out(values.json ? JSON.stringify({ removed }) : `Removed ${removed}`);
      }
      const { rule } = await api('PATCH', target, { body: { enabled: sub === 'enable' } });
      return io.out(values.json ? JSON.stringify(rule, null, 2) : describeRule(rule));
    }
    case 'clear': {
      const { removed } = await api('DELETE', '/rules');
      return io.out(values.json ? JSON.stringify({ removed }) : `Removed ${removed} rule${removed === 1 ? '' : 's'}.`);
    }
    default:
      throw new CliError(`Unknown rules command "${sub}".\n${RULES_HELP}`, EXIT_USAGE);
  }
};

/** Runs one CLI invocation and returns its exit code. */
const PAGE_OPTIONS = {
  json: { type: 'boolean' },
  reveal: { type: 'boolean' },
  timeout: { type: 'string' },
} as const;

/** Commands that read the page: their output is the data, and what happened around it goes to stderr. */
const PAGE_READS = new Set(['snapshot', 'text', 'html', 'lists', 'extract', 'eval', 'screenshot']);

const pageCommand = async (api: ApiCall, io: Io, args: string[]): Promise<number> => {
  const [sub = '', ...rest] = args;
  const usage = (text: string) => new CliError(`Usage: hermes page ${text}`, EXIT_USAGE);
  const specs: Record<string, OptionSpec> = {
    open: { show: { type: 'boolean' }, browser: { type: 'string' } },
    goto: { show: { type: 'boolean' }, browser: { type: 'string' } },
    snapshot: { text: { type: 'boolean' }, max: { type: 'string' } },
    fill: { enter: { type: 'boolean' } },
    extract: { field: { type: 'string', multiple: true }, limit: { type: 'string', short: 'n' } },
    screenshot: { full: { type: 'boolean' } },
  };
  const { values, positionals } = parseCommandArgs(rest, { ...PAGE_OPTIONS, ...(specs[sub] || {}) });
  const [first, second] = positionals;
  const seconds = toNumber(values.timeout, 'timeout');

  let body: Record<string, unknown>;
  switch (sub) {
    case 'open':
    case 'goto':
      if (!first) throw usage('open <url> [--show] [--browser <id>]');
      body = { action: 'goto', url: first, show: values.show, browser: values.browser };
      break;
    case 'snapshot':
      body = { action: 'snapshot', target: first, includeText: values.text, max: toNumber(values.max, 'max') };
      break;
    case 'click':
      if (!first) throw usage('click <target>');
      body = { action: 'click', target: first };
      break;
    case 'fill':
    case 'type':
      if (!first || second === undefined) throw usage('fill <target> <text> [--enter]');
      body = { action: 'fill', target: first, text: second, enter: values.enter };
      break;
    case 'select':
      if (!first || second === undefined) throw usage('select <target> <option>');
      body = { action: 'select', target: first, value: second };
      break;
    case 'press':
      if (!first) throw usage('press <key>');
      body = { action: 'press', key: first };
      break;
    case 'scroll':
      body = { action: 'scroll', target: first || 'down' };
      break;
    case 'back':
    case 'forward':
    case 'reload':
    case 'lists':
      body = { action: sub };
      break;
    case 'wait':
    case 'text':
    case 'html':
      body = { action: sub, target: first };
      break;
    case 'extract':
      if (!first) throw usage('extract <rows selector> [--field <name>=<selector>[@<attr>]]... [--limit <n>]');
      body = { action: 'extract', selector: first, fields: ((values.field as string[]) || []).map(parseFieldSpec), limit: toNumber(values.limit, 'limit') };
      break;
    case 'eval':
      if (!first) throw usage('eval <javascript>');
      body = { action: 'eval', expression: positionals.join(' ') };
      break;
    case 'screenshot':
      if (!first) throw usage('screenshot <file.png> [--full]');
      body = { action: 'screenshot', full: values.full };
      break;
    case 'status':
    case 'close': {
      const answer = await api('POST', '/page', { body: { action: sub } });
      if (values.json) return io.out(JSON.stringify(answer, null, 2)), 0;
      if (sub === 'close') io.out(answer.closed ? 'Browser closed.' : 'No page was open.');
      else io.out(answer.open ? `A page is open in ${answer.browser}${answer.window ? ' (with a window)' : ' (no window)'}.` : 'No page is open.');
      return 0;
    }
    default:
      throw new CliError(`${sub ? `Unknown page command "${sub}"` : 'A page command is required'}. Run "hermes page --help".`, EXIT_USAGE);
  }

  const report: PageReport = await api('POST', '/page', {
    body: { ...body, ...(seconds !== undefined ? { timeoutMs: Math.round(seconds * 1000) } : {}) },
    query: { reveal: values.reveal },
  });
  const result = report.result || {};

  if (sub === 'screenshot') {
    const file = path.resolve(first);
    fs.writeFileSync(file, Buffer.from(String(result.png || ''), 'base64'));
    delete result.png;
    result.file = file;
  }
  if (values.json) return io.out(JSON.stringify(report, null, 2)), 0;

  const reads = PAGE_READS.has(sub);
  switch (sub) {
    case 'snapshot':
      io.out(formatSnapshot(result as any));
      break;
    case 'text':
    case 'html':
      io.raw(String(result.text ?? ''));
      io.raw('\n');
      break;
    case 'lists':
      io.out(formatLists(result.blocks || []));
      break;
    case 'extract':
      io.out(JSON.stringify(result.rows || [], null, 2));
      io.err(`${pluralize((result.rows || []).length, 'row')}${result.count > (result.rows || []).length ? ` of ${result.count}` : ''}.`);
      break;
    case 'eval':
      io.out(typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2));
      break;
    case 'screenshot':
      io.out(`Wrote ${result.file}`);
      break;
    case 'click':
      io.out(`Clicked ${result.clicked}.`);
      break;
    case 'fill':
    case 'type':
      io.out(`Filled ${result.filled}.`);
      break;
    case 'select':
      io.out(`Selected "${result.selected}" in ${result.in}.`);
      break;
    case 'press':
      io.out(`Pressed ${result.pressed}.`);
      break;
    case 'scroll':
      io.out(`Scrolled to ${result.scrollY} of ${Math.max(0, (result.pageHeight || 0) - (result.viewportHeight || 0))}.`);
      break;
    case 'wait':
      if (result.found) io.out(`Found ${result.found}.`);
      break;
    default:
      break;
  }
  // A read causes no request, as a rule: say so only when it did (an eval that fetches).
  if (!reads) io.out(formatPageReport(report));
  else if (report.requests.length || report.dialogs.length) io.err(formatPageReport(report));
  const hidden = hiddenSecretsNote(report.secretsHidden, '--reveal shows the values, "hermes page fill" accepts the placeholders');
  if (hidden) io.err(hidden);
  return 0;
};

export const run = async (argv: string[], api: ApiCall = callControlApi, io: Io = defaultIo): Promise<number> => {
  const [command, ...args] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    io.out(HELP);
    return command ? 0 : EXIT_USAGE;
  }
  if (command !== 'run' && args.some((arg) => arg === '--help' || arg === '-h')) {
    const help: Record<string, string> = { rules: RULES_HELP, rule: RULES_HELP, page: PAGE_HELP, probe: PROBE_HELP, surface: PROBE_HELP, scope: PROBE_HELP };
    io.out(help[command] || HELP);
    return 0;
  }
  const json = (data: unknown) => io.out(JSON.stringify(data, null, 2));
  // With --json the count is in the answer itself (secretsHidden).
  const note = (hidden: number | undefined, advice?: string) => {
    const line = hiddenSecretsNote(hidden, advice);
    if (line) io.err(line);
  };

  switch (command) {
    case 'start': {
      const { values } = parseCommandArgs(args, { window: { type: 'boolean' }, lan: { type: 'boolean' }, json: { type: 'boolean' } });
      await startApp(api, io, values);
      return 0;
    }
    case 'stop': {
      await api('POST', '/quit');
      io.out('Hermes Proxy stopped.');
      return 0;
    }
    case 'status': {
      const { values } = parseCommandArgs(args, { json: { type: 'boolean' } });
      const status = await api('GET', '/status');
      if (values.json) return json(status), 0;
      io.out(`Hermes Proxy ${status.version} (pid ${status.pid}${status.headless ? ', no window' : ''})`);
      io.out(`proxy:    ${status.ready ? status.proxyUrl : 'starting…'}  (${status.lanHost ? `other devices: ${status.lanHost}:${status.proxyPort}` : 'this computer only'})`);
      io.out(`CA cert:  ${status.caCertPath || '(not ready)'}`);
      const capture: CaptureSummary | undefined = status.capture;
      const problems = capture
        ? [capture.failed ? `${capture.failed} failed` : '', capture.pending ? `${capture.pending} pending` : ''].filter(Boolean)
        : [];
      io.out(
        `capture:  ${status.capturePaused ? 'paused' : 'recording'}, ${capture?.requests ?? status.requests} requests` +
          `${problems.length ? ` (${problems.join(', ')})` : ''}, ${status.rules} rules`,
      );
      for (const failure of capture?.tlsFailures || []) {
        io.out(`no TLS:   ${failure.host}: ${failureLabel(failure.failure)} (${pluralize(failure.attempts, 'handshake')})`);
      }
      return 0;
    }
    case 'env': {
      const { values } = parseCommandArgs(args, { json: { type: 'boolean' } });
      const { env } = await api('GET', '/env');
      if (values.json) return json(env), 0;
      Object.entries(env as Record<string, string>).forEach(([name, value]) => io.out(`export ${name}=${shellQuote(value)}`));
      return 0;
    }
    case 'run': {
      // Options are only read before "--": without it, everything is the command.
      const separator = args.indexOf('--');
      if (separator < 0) return runThroughProxy(api, io, args);
      const { values } = parseCommandArgs(args.slice(0, separator), { quiet: { type: 'boolean', short: 'q' } });
      return runThroughProxy(api, io, args.slice(separator + 1), { quiet: values.quiet });
    }
    case 'browser':
    case 'browsers': {
      const { values, positionals } = parseCommandArgs(args, { json: { type: 'boolean' } });
      if (positionals[0]) {
        await api('POST', '/browsers/launch', { body: { id: positionals[0] } });
        io.out(`Opened ${positionals[0]} through Hermes Proxy.`);
        return 0;
      }
      const { browsers } = await api('GET', '/browsers');
      if (values.json) return json(browsers), 0;
      if (!browsers.length) io.out('No supported browser found.');
      browsers.forEach((browser: { id: string; name: string }) => io.out(`${browser.id}  ${browser.name}`));
      return 0;
    }
    case 'page':
      return pageCommand(api, io, args);
    case 'surface': {
      const { values, positionals } = parseCommandArgs(args, { ...FILTER_OPTIONS, all: { type: 'boolean' } });
      const data = await api('GET', '/surface', {
        query: { filter: buildFilter(values, positionals), since: values.since, static: !values['no-static'] && values.all, reveal: values.reveal },
      });
      if (values.json) return json(data), 0;
      if (data.endpoints.length) io.out(formatSurface(data.endpoints, values.all));
      io.err(
        data.endpoints.length
          ? `${pluralize(data.endpoints.length, 'endpoint')} in ${pluralize(data.scanned, 'request')}. "hermes probe <id>" tests the inputs of one.`
          : `No endpoint in ${pluralize(data.scanned, 'request')}.`,
      );
      note(data.secretsHidden, '--reveal shows the values');
      return 0;
    }
    case 'scope': {
      const { values, positionals } = parseCommandArgs(args, { json: { type: 'boolean' } });
      const [action, host] = positionals;
      let data;
      if (!action || action === 'list') data = await api('GET', '/scope');
      else if (action === 'add' && host) data = await api('POST', '/scope', { body: { host } });
      else if ((action === 'rm' || action === 'remove') && host) data = await api('DELETE', `/scope/${encodeURIComponent(host)}`);
      else throw new CliError('Usage: hermes scope [add|rm <host>]', EXIT_USAGE);
      if (values.json) return json(data), 0;
      if (data.added) io.out(`${data.added} can now be probed.`);
      if (data.removed) io.out(`${data.removed} is no longer in scope.`);
      if (!data.added && !data.removed) {
        if (data.scope.length) data.scope.forEach((line: string) => io.out(line));
        else io.out('No host is in scope: "hermes probe" only accepts this computer. Add one with "hermes scope add <host>".');
      }
      return 0;
    }
    case 'probe': {
      const { values, positionals } = parseCommandArgs(args, {
        json: { type: 'boolean' },
        reveal: { type: 'boolean' },
        param: { type: 'string', multiple: true },
        checks: { type: 'string' },
        'max-requests': { type: 'string' },
      });
      if (!positionals[0]) throw new CliError('Usage: hermes probe <id> [--param <name>]... [--checks <list>] [--max-requests <n>]', EXIT_USAGE);
      const report: ProbeReportView = await api('POST', `/entries/${encodeURIComponent(positionals[0])}/probe`, {
        body: {
          params: values.param,
          checks: values.checks ? String(values.checks).split(',').map((check) => check.trim()).filter(Boolean) : undefined,
          maxRequests: toNumber(values['max-requests'], 'max-requests'),
        },
        query: { reveal: values.reveal },
      });
      if (values.json) return json(report), 0;
      io.out(formatProbeReport(report));
      note(report.secretsHidden, '--reveal shows the values');
      return 0;
    }
    case 'find':
    case 'search': {
      const { values, positionals } = parseCommandArgs(args, { ...FILTER_OPTIONS, limit: { type: 'string', short: 'n' } });
      const [text, ...terms] = positionals;
      if (!text) throw new CliError('Usage: hermes find <text> [filter]', EXIT_USAGE);
      const data = await api('GET', '/find', {
        query: {
          text,
          filter: buildFilter(values, terms),
          since: values.since,
          noStatic: values['no-static'],
          limit: toNumber(values.limit, 'limit'),
          reveal: values.reveal,
        },
      });
      if (values.json) return json(data), 0;
      for (const match of data.matches) {
        io.out(formatSummaryLine(match));
        const where = match.paths.length
          ? `${match.paths.join(', ')}${match.morePaths ? ` (+${match.morePaths} more)` : ''}`
          : match.snippet;
        io.out(`    ${match.where}: ${where}`);
      }
      io.err(
        data.matches.length
          ? `${pluralize(data.matches.length, 'place')}${data.more ? ` (${data.more} more not listed: narrow the filter or raise --limit)` : ''} in ${pluralize(data.scanned, 'request')}. ` +
              '"hermes request <id> --response-body" prints the whole body.'
          : `"${text}" is in none of the ${pluralize(data.scanned, 'request')} read. Text drawn by a script, or split across elements, is not in any response as shown.`,
      );
      note(data.secretsHidden);
      return data.matches.length ? 0 : EXIT_ERROR;
    }
    case 'requests':
    case 'ls': {
      const { values, positionals } = parseCommandArgs(args, { ...FILTER_OPTIONS, limit: { type: 'string', short: 'n' } });
      const data = await api('GET', '/entries', {
        query: {
          filter: buildFilter(values, positionals),
          since: values.since,
          noStatic: values['no-static'],
          limit: toNumber(values.limit, 'limit'),
          reveal: values.reveal,
        },
      });
      if (values.json) return json(data), 0;
      data.entries.forEach((entry: EntrySummary) => io.out(formatSummaryLine(entry)));
      const shown = data.entries.length;
      io.err(
        shown < data.matched
          ? `Showing the last ${shown} of ${data.matched} matching requests (${data.total} captured). Narrow the filter or raise --limit.`
          : `${data.matched} matching request${data.matched === 1 ? '' : 's'} (${data.total} captured).`,
      );
      note(data.secretsHidden);
      return 0;
    }
    case 'request':
    case 'show': {
      const { values, positionals } = parseCommandArgs(args, {
        json: { type: 'boolean' },
        'max-bytes': { type: 'string' },
        'request-body': { type: 'boolean' },
        'response-body': { type: 'boolean' },
        curl: { type: 'boolean' },
        reveal: { type: 'boolean' },
      });
      if (!positionals[0]) throw new CliError('Usage: hermes request <id>', EXIT_USAGE);
      const base = `/entries/${encodeURIComponent(positionals[0])}`;
      if (values['request-body'] || values['response-body']) {
        const body = await api('GET', `${base}/body`, {
          query: { side: values['request-body'] ? 'request' : 'response', reveal: values.reveal },
        });
        // Before the body: it has no line ending of its own, and the note would be glued to its last line.
        note(body.secretsHidden);
        io.raw(body.text);
        return 0;
      }
      if (values.curl) {
        const curl = await api('GET', `${base}/curl`, { query: { reveal: values.reveal } });
        io.out(curl.text);
        // A command that cannot be run as printed has to say so.
        note(curl.secretsHidden, `this command will not work as printed. "hermes replay ${positionals[0]}" sends the real request, --reveal prints the values`);
        return 0;
      }
      const detail = await api('GET', base, { query: { maxBytes: toNumber(values['max-bytes'], 'max-bytes'), reveal: values.reveal } });
      if (values.json) return json(detail), 0;
      io.out(formatDetail(detail));
      note(detail.secretsHidden);
      return 0;
    }
    case 'wait': {
      const { values, positionals } = parseCommandArgs(args, {
        ...FILTER_OPTIONS,
        timeout: { type: 'string' },
        count: { type: 'string' },
      });
      const timeoutSeconds = toNumber(values.timeout, 'timeout') ?? 30;
      const data = await api('GET', '/wait', {
        query: {
          filter: buildFilter(values, positionals),
          since: values.since,
          noStatic: values['no-static'],
          count: toNumber(values.count, 'count'),
          timeoutMs: Math.round(timeoutSeconds * 1000),
          reveal: values.reveal,
        },
      });
      if (values.json) json(data);
      else {
        data.entries.forEach((entry: EntrySummary) => io.out(formatSummaryLine(entry)));
        note(data.secretsHidden);
      }
      if (data.blockedBy) {
        io.err(`Gave up waiting: ${data.blockedBy.error || `the client refused TLS for ${data.blockedBy.url}.`}`);
        return EXIT_BLOCKED;
      }
      if (data.timedOut) {
        io.err(`Timed out after ${timeoutSeconds}s waiting for a matching request.`);
        const refusedHosts = Array.from(
          new Set<string>((data.tlsFailures || []).map((entry: EntrySummary) => entry.url.replace(/^https:\/\//, ''))),
        );
        if (refusedHosts.length) {
          io.err(`Meanwhile the client gave up on TLS for ${refusedHosts.join(', ')}: requests to ${refusedHosts.length === 1 ? 'it' : 'them'} cannot be captured (hermes requests state:failed).`);
        }
        return EXIT_TIMEOUT;
      }
      return 0;
    }
    case 'replay': {
      const { values, positionals } = parseCommandArgs(args, {
        json: { type: 'boolean' },
        method: { type: 'string', short: 'X' },
        url: { type: 'string' },
        header: { type: 'string', short: 'H', multiple: true },
        'remove-header': { type: 'string', multiple: true },
        body: { type: 'string', short: 'd' },
        'body-file': { type: 'string' },
        'max-bytes': { type: 'string' },
        reveal: { type: 'boolean' },
      });
      if (!positionals[0]) throw new CliError('Usage: hermes replay <id> [options]', EXIT_USAGE);
      const detail = await api('POST', `/entries/${encodeURIComponent(positionals[0])}/replay`, {
        query: { maxBytes: toNumber(values['max-bytes'], 'max-bytes'), reveal: values.reveal },
        body: {
          method: values.method,
          url: values.url,
          headers: parseHeaderArgs(values.header, 'header'),
          removeHeaders: values['remove-header'],
          body: readTextOption(values.body, values['body-file'], 'body'),
        },
      });
      if (values.json) return json(detail), 0;
      io.out(formatDetail(detail));
      note(detail.secretsHidden);
      return 0;
    }
    case 'findings': {
      const { values, positionals } = parseCommandArgs(args, {
        ...FILTER_OPTIONS,
        severity: { type: 'string' },
        markdown: { type: 'boolean' },
      });
      const data = await api('GET', '/findings', {
        query: {
          filter: buildFilter(values, positionals),
          since: values.since,
          noStatic: values['no-static'],
          severity: values.severity,
          format: values.markdown ? 'markdown' : undefined,
          reveal: values.reveal,
        },
      });
      if (values.markdown) return io.out(data.text), note(data.secretsHidden), 0;
      if (values.json) return json(data), 0;
      for (const issue of data.issues) {
        io.out(`[${issue.severity}] ${issue.title} - ${issue.host}${issue.subject ? ` (${issue.subject})` : ''}  (${issue.check}, ${issue.count} request${issue.count === 1 ? '' : 's'})`);
        for (const occurrence of issue.occurrences.slice(0, 3)) {
          io.out(`    ${shortId(occurrence.entryId)} ${occurrence.method} ${occurrence.url}: ${occurrence.evidence}`);
        }
        if (issue.count > 3) io.out(`    … ${issue.count - 3} more (hermes requests finding:${issue.check} host:${issue.host})`);
      }
      io.err(`${data.issues.length} issue${data.issues.length === 1 ? '' : 's'} in ${data.scanned} requests.`);
      note(data.secretsHidden);
      return 0;
    }
    case 'export': {
      const { values, positionals } = parseCommandArgs(args, { ...FILTER_OPTIONS, output: { type: 'string', short: 'o' } });
      const file = values.output || (positionals[0] && /\.(har|json)$/i.test(positionals[0]) ? positionals.shift() : undefined);
      const har = await api('GET', '/har', {
        query: { filter: buildFilter(values, positionals), since: values.since, noStatic: values['no-static'], reveal: values.reveal },
      });
      const text = JSON.stringify(har, null, 2);
      // A HAR is made to be passed on: say that this one cannot be replayed elsewhere.
      const hiddenAdvice = 'the file is safe to share but will not replay elsewhere, --reveal writes the values';
      if (!file) return io.out(text), note(har.log._secretsHidden, hiddenAdvice), 0;
      fs.writeFileSync(file, text, 'utf8');
      io.out(`Wrote ${har.log.entries.length} requests to ${file}`);
      note(har.log._secretsHidden, hiddenAdvice);
      return 0;
    }
    case 'import': {
      const { positionals } = parseCommandArgs(args, {});
      if (!positionals[0]) throw new CliError('Usage: hermes import <file.har>', EXIT_USAGE);
      const { imported } = await api('POST', '/har/import', { body: { path: path.resolve(positionals[0]) } });
      io.out(`Imported ${imported} requests.`);
      return 0;
    }
    case 'clear': {
      const { values, positionals } = parseCommandArgs(args, FILTER_OPTIONS);
      const { removed } = await api('DELETE', '/entries', {
        query: { filter: buildFilter(values, positionals), since: values.since, noStatic: values['no-static'] },
      });
      io.out(values.json ? JSON.stringify({ removed }) : `Removed ${removed} request${removed === 1 ? '' : 's'}.`);
      return 0;
    }
    case 'pause':
    case 'resume': {
      const { capturePaused } = await api('POST', '/capture', { body: { paused: command === 'pause' } });
      io.out(capturePaused ? 'Capture paused.' : 'Capture recording.');
      return 0;
    }
    case 'rules':
    case 'rule':
      await rulesCommand(api, io, args);
      return 0;
    default:
      throw new CliError(`Unknown command "${command}". Run "hermes --help".`, EXIT_USAGE);
  }
};

/** Entry point for bin/hermes.js. */
export const main = async (argv = process.argv.slice(2)) => {
  try {
    process.exitCode = await run(argv);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EPIPE') return;
    process.stderr.write(`hermes: ${(err as Error)?.message || err}\n`);
    process.exitCode = err instanceof CliError ? err.exitCode : EXIT_ERROR;
  }
};
