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
  start [--window]           Start Hermes Proxy in the background (no window unless --window)
  stop                       Quit the running Hermes Proxy
  status                     Proxy address, CA certificate path, capture state
  env                        Print "export ..." lines that route a shell through the proxy
  run -- <command...>        Run a command through the proxy, then report what was captured
  browser [<id>]             List supported browsers, or open one through the proxy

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

Request ids can be shortened to the 8 characters shown by "hermes requests".
Exit codes: 0 ok, 1 error, 2 usage, 3 Hermes Proxy is not running, 4 wait blocked by a TLS refusal,
124 wait timed out. "hermes run" exits with the command's own code.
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
}

const defaultIo: Io = {
  out: (text) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`),
  err: (text) => process.stderr.write(text.endsWith('\n') ? text : `${text}\n`),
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
    const child = spawn(command, [...args, ...(values.window ? [] : ['--headless'])], {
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
  io.out(`${running ? 'Already running' : 'Started'}: proxy at ${status.proxyUrl}, CA certificate at ${status.caCertPath}`);
  io.out('Route a shell through it with: eval "$(hermes env)"   or one command with: hermes run -- <command>');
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
export const run = async (argv: string[], api: ApiCall = callControlApi, io: Io = defaultIo): Promise<number> => {
  const [command, ...args] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    io.out(HELP);
    return command ? 0 : EXIT_USAGE;
  }
  if (command !== 'run' && args.some((arg) => arg === '--help' || arg === '-h')) {
    io.out(command === 'rules' || command === 'rule' ? RULES_HELP : HELP);
    return 0;
  }
  const json = (data: unknown) => io.out(JSON.stringify(data, null, 2));

  switch (command) {
    case 'start': {
      const { values } = parseCommandArgs(args, { window: { type: 'boolean' }, json: { type: 'boolean' } });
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
      io.out(`proxy:    ${status.ready ? status.proxyUrl : 'starting…'}${status.lanHost ? `  (other devices: ${status.lanHost}:${status.proxyPort})` : ''}`);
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
    case 'requests':
    case 'ls': {
      const { values, positionals } = parseCommandArgs(args, { ...FILTER_OPTIONS, limit: { type: 'string', short: 'n' } });
      const data = await api('GET', '/entries', {
        query: {
          filter: buildFilter(values, positionals),
          since: values.since,
          noStatic: values['no-static'],
          limit: toNumber(values.limit, 'limit'),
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
      });
      if (!positionals[0]) throw new CliError('Usage: hermes request <id>', EXIT_USAGE);
      const base = `/entries/${encodeURIComponent(positionals[0])}`;
      if (values['request-body'] || values['response-body']) {
        const { text } = await api('GET', `${base}/body`, { query: { side: values['request-body'] ? 'request' : 'response' } });
        process.stdout.write(text);
        return 0;
      }
      if (values.curl) return io.out((await api('GET', `${base}/curl`)).text), 0;
      const detail = await api('GET', base, { query: { maxBytes: toNumber(values['max-bytes'], 'max-bytes') } });
      io.out(values.json ? JSON.stringify(detail, null, 2) : formatDetail(detail));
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
        },
      });
      if (values.json) json(data);
      else data.entries.forEach((entry: EntrySummary) => io.out(formatSummaryLine(entry)));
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
      });
      if (!positionals[0]) throw new CliError('Usage: hermes replay <id> [options]', EXIT_USAGE);
      const detail = await api('POST', `/entries/${encodeURIComponent(positionals[0])}/replay`, {
        query: { maxBytes: toNumber(values['max-bytes'], 'max-bytes') },
        body: {
          method: values.method,
          url: values.url,
          headers: parseHeaderArgs(values.header, 'header'),
          removeHeaders: values['remove-header'],
          body: readTextOption(values.body, values['body-file'], 'body'),
        },
      });
      io.out(values.json ? JSON.stringify(detail, null, 2) : formatDetail(detail));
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
        },
      });
      if (values.markdown) return io.out(data.text), 0;
      if (values.json) return json(data), 0;
      for (const issue of data.issues) {
        io.out(`[${issue.severity}] ${issue.title} - ${issue.host}${issue.subject ? ` (${issue.subject})` : ''}  (${issue.check}, ${issue.count} request${issue.count === 1 ? '' : 's'})`);
        for (const occurrence of issue.occurrences.slice(0, 3)) {
          io.out(`    ${shortId(occurrence.entryId)} ${occurrence.method} ${occurrence.url}: ${occurrence.evidence}`);
        }
        if (issue.count > 3) io.out(`    … ${issue.count - 3} more (hermes requests finding:${issue.check} host:${issue.host})`);
      }
      io.err(`${data.issues.length} issue${data.issues.length === 1 ? '' : 's'} in ${data.scanned} requests.`);
      return 0;
    }
    case 'export': {
      const { values, positionals } = parseCommandArgs(args, { ...FILTER_OPTIONS, output: { type: 'string', short: 'o' } });
      const file = values.output || (positionals[0] && /\.(har|json)$/i.test(positionals[0]) ? positionals.shift() : undefined);
      const har = await api('GET', '/har', {
        query: { filter: buildFilter(values, positionals), since: values.since, noStatic: values['no-static'] },
      });
      const text = JSON.stringify(har, null, 2);
      if (!file) return io.out(text), 0;
      fs.writeFileSync(file, text, 'utf8');
      io.out(`Wrote ${har.log.entries.length} requests to ${file}`);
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
