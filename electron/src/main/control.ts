/**
 * Local control API for the `hermes` CLI (and anything else that automates the proxy):
 * JSON over HTTP on a per-user Unix socket / named pipe. See `hermes --help`.
 */
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import { app } from 'electron';
import {
  AgentError,
  DEFAULT_MAX_BODY_BYTES,
  buildEntryDetail,
  buildEntryMatcher,
  buildHostMatcher,
  buildProxyEnv,
  buildRuleFromSpec,
  collectEntryIssues,
  entryTime as entryTimeOf,
  getBodyText,
  mergeReplayHeaders,
  parseSince,
  resolveEntry,
  selectEntries,
  summarizeCapture,
  summarizeEntry,
} from './agent';
import {
  broadcastCapturePaused,
  broadcastClearTraffic,
  broadcastRulesUpdated,
  deleteEntries,
  entryEvents,
} from './broadcast';
import { closePageDriver, getInstalledBrowsers, getPageDriver, launchInstalledBrowser, openPageDriver } from './browser-launcher';
import { DriverError, type ActionReport, type PageAction, type PageRequest } from './driver';
import { PROBE_CHECKS, runProbe, type ProbeCheck } from './probe';
import { isInScope, loadScope, normalizeScopeHost, saveScope } from './scope';
import { findText } from './search';
import { buildSurface } from './surface';
import { buildCurlCommand } from './commands';
import { getControlDir, getControlSocketPath } from './control-path';
import { buildEntryUrl, buildHarEntry } from './entries';
import { buildHarLog, importHarFromFile } from './har';
import { getHeaderValue } from './http';
import { repeatEntryRequest } from './replay';
import { normalizeRule, persistRules } from './rules';
import { countPlaceholders, createRedactor, hasPlaceholder, learnSecrets, secretVault, type Redactor } from './secrets';
import {
  clearEntries,
  getCaCertPath,
  getEntries,
  getProxyHost,
  getProxyPort,
  getRules,
  isCapturePaused,
  listensOnAllInterfaces,
  setCapturePaused,
  setRules,
} from './state';
import type { ProxyEntry, Rule } from './types';
import { isHttpExchange, isPending, isTlsFailure } from '../../../src/utils/capture';
import { issuesToMarkdown, type Issue } from '../../../src/utils/findings';

const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_SETTLE_MS = 10_000;

let server: http.Server | null = null;
let listeningPath: string | null = null;
let headless = false;

type Query = URLSearchParams;

const queryOf = (query: Query) => ({
  filter: query.get('filter'),
  since: parseSince(query.get('since')),
  noStatic: query.get('noStatic') === '1',
});

const intParam = (query: Query, name: string, fallback: number) => {
  const raw = query.get(name);
  if (raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new AgentError(400, `Invalid ${name} "${raw}".`);
  return Math.floor(value);
};

/** A duration or count from the query, never above `max` (written as a comparison: code scanning reads it as a bound). */
const boundedIntParam = (query: Query, name: string, fallback: number, max: number) => {
  const value = intParam(query, name, fallback);
  if (value > max) return max;
  return value;
};

const readJsonBody = (req: http.IncomingMessage) =>
  new Promise<any>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BODY_BYTES) {
        reject(new AgentError(413, 'Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new AgentError(400, 'Request body is not valid JSON.'));
      }
    });
    req.on('error', reject);
  });

/**
 * How one call shows traffic. Secrets are hidden unless the caller asks to see them (`reveal=1`):
 * what the control API returns usually ends up in a script's output or an AI agent's context.
 * Null means "as captured".
 */
const redactorFor = (query: Query): Redactor | null => {
  if (query.get('reveal') === '1') return null;
  // First, so that a value is hidden even where nothing but another request says it is a secret.
  learnSecrets(getEntries(), secretVault);
  return createRedactor(secretVault);
};

type Summary = ReturnType<typeof summarizeEntry>;

const showSummary = (summary: Summary, redactor: Redactor | null): Summary =>
  redactor
    ? { ...summary, url: redactor.url(summary.url), ...(summary.error ? { error: redactor.text(summary.error) } : {}) }
    : summary;

const showCapture = (capture: ReturnType<typeof summarizeCapture>, redactor: Redactor | null) =>
  redactor
    ? {
        ...capture,
        failures: capture.failures.map((failure) => ({ ...failure, url: redactor.url(failure.url), error: redactor.text(failure.error) })),
      }
    : capture;

/** Says how many different secrets the answer hides, when it hides any. */
const withHiddenCount = <T extends object>(payload: T, hidden: number) => (hidden ? { ...payload, secretsHidden: hidden } : payload);

const showDetail = (entry: ProxyEntry, query: Query) => {
  const maxBytes = intParam(query, 'maxBytes', DEFAULT_MAX_BODY_BYTES);
  const redactor = redactorFor(query);
  if (!redactor) return buildEntryDetail(entry, maxBytes);
  const shown = redactor.entry(entry);
  return withHiddenCount(buildEntryDetail(entry, maxBytes, { shown, evidence: redactor.evidence }), redactor.values.size);
};

const MAX_OCCURRENCES = 10;
// Findings of these categories quote a value found in the response body.
const QUOTES_BODY = new Set(['secrets', 'tokens']);

/**
 * Issues with the URLs and evidence of their occurrences made safe to show. Evidence quotes the first
 * and last characters of a secret: knowing the secrets of the entry it is about is what lets them be
 * replaced, so each entry is read once, and its body only when a finding quotes it.
 */
const showIssues = (issues: Issue[], entries: ProxyEntry[], redactor: Redactor): Issue[] => {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const readers = new Map<string, Redactor>();
  const bodiesRead = new Set<string>();
  const readerOf = (entry: ProxyEntry, withBody: boolean) => {
    let reader = readers.get(entry.id);
    if (!reader) {
      reader = createRedactor(secretVault);
      reader.headers(entry.requestHeaders);
      reader.headers(entry.responseHeaders);
      if (entry.query) reader.query(entry.query);
      readers.set(entry.id, reader);
    }
    if (withBody && !bodiesRead.has(entry.id)) {
      bodiesRead.add(entry.id);
      reader.body(getBodyText(entry, 'response'), getHeaderValue(entry.responseHeaders, 'content-type'));
    }
    return reader;
  };
  return issues.map((issue) => ({
    ...issue,
    occurrences: issue.occurrences.map((occurrence, index) => {
      const entry = byId.get(occurrence.entryId);
      // Only the first ones are ever listed: the others keep their place for the count.
      if (!entry || index >= MAX_OCCURRENCES) return { ...occurrence, url: redactor.url(occurrence.url), evidence: '' };
      const reader = readerOf(entry, QUOTES_BODY.has(issue.check.category));
      return { ...occurrence, url: reader.url(occurrence.url), evidence: reader.evidence(occurrence.evidence) };
    }),
  }));
};

/** Puts the values back where a caller used placeholders, or refuses when one stands for nothing. */
const resolveSecrets = (text: string, encode?: (value: string) => string) => {
  const { text: resolved, unknown } = secretVault.resolve(text, encode);
  if (unknown.length) {
    throw new AgentError(
      400,
      `${unknown.join(', ')} ${unknown.length === 1 ? 'does' : 'do'} not stand for a secret of the current capture. ` +
        'Placeholders come from "hermes request" and stop working once the traffic they came from is cleared.',
    );
  }
  return resolved;
};

/** How a secret has to be written inside a body of that type. */
const bodyEncoder = (contentType: string) => {
  const type = contentType.toLowerCase();
  if (type.includes('json')) return (value: string) => JSON.stringify(value).slice(1, -1);
  if (type.includes('x-www-form-urlencoded')) return encodeURIComponent;
  return undefined;
};

/** Resource types that are the page's furniture, not its data. */
const STATIC_RESOURCES = new Set(['Image', 'Stylesheet', 'Font', 'Script', 'Media', 'Manifest', 'Other', 'Ping', 'Prefetch']);

const withoutFragment = (url: string) => {
  const at = url.indexOf('#');
  return at < 0 ? url : url.slice(0, at);
};

/**
 * Ties the requests the browser reports to the exchanges the proxy captured, so that each can be
 * read in full or replayed by id. A request with no id never reached the proxy (the browser had
 * the answer in its cache).
 */
const linkPageRequests = (requests: PageRequest[], redactor: Redactor | null) => {
  const earliest = requests.reduce((min, request) => Math.min(min, request.startedAt), Date.now()) - 2000;
  const byKey = new Map<string, ProxyEntry[]>();
  // Stored newest first: stop at what is older than the action.
  for (const entry of getEntries()) {
    if (entryTimeOf(entry) < earliest) break;
    const key = `${entry.method} ${withoutFragment(buildEntryUrl(entry))}`;
    const list = byKey.get(key);
    if (list) list.push(entry);
    else byKey.set(key, [entry]);
  }
  let staticCount = 0;
  const listed: Array<Record<string, unknown>> = [];
  for (const request of requests) {
    // The oldest captured exchange not yet given to an earlier request for the same address.
    const entry = byKey.get(`${request.method} ${withoutFragment(request.url)}`)?.pop();
    if (STATIC_RESOURCES.has(request.type)) {
      staticCount += 1;
      continue;
    }
    const summary = entry ? showSummary(summarizeEntry(entry), redactor) : null;
    listed.push({
      ...(summary ? { id: summary.id } : {}),
      resource: request.type,
      method: request.method,
      url: summary ? summary.url : redactor ? redactor.url(request.url) : request.url,
      status: summary?.status ?? request.status,
      ...(summary ? { type: summary.type, responseSize: summary.responseSize, ...(summary.severity ? { severity: summary.severity } : {}) } : {}),
      ...(request.failed ? { failed: request.failed } : {}),
    });
  }
  return { requests: listed, staticRequests: staticCount };
};

/** The same value with every string in it made safe to show. */
const showValue = (value: unknown, redactor: Redactor): unknown => {
  if (typeof value === 'string') return redactor.text(value);
  if (Array.isArray(value)) return value.map((item) => showValue(item, redactor));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, showValue(item, redactor)]));
  }
  return value;
};

const showReport = (report: ActionReport, query: Query) => {
  const redactor = redactorFor(query);
  const { png, ...result } = report.result as { png?: string };
  const shown = redactor ? (showValue(result, redactor) as Record<string, unknown>) : result;
  const page = redactor ? { url: redactor.url(report.page.url), title: redactor.text(report.page.title) } : report.page;
  return withHiddenCount(
    {
      page,
      result: png ? { ...shown, png } : shown,
      ...linkPageRequests(report.requests, redactor),
      dialogs: redactor ? report.dialogs.map((dialog) => ({ ...dialog, message: redactor.text(dialog.message) })) : report.dialogs,
      stillLoading: report.stillLoading,
    },
    redactor?.values.size ?? 0,
  );
};

const runPageAction = async (body: any, query: Query) => {
  const action: PageAction = { ...body, action: String(body?.action || '') };
  if (action.action === 'close') return { closed: closePageDriver() };
  if (action.action === 'status') {
    const driver = getPageDriver();
    return driver ? { open: true, browser: driver.info.browserName, window: driver.info.show } : { open: false };
  }
  // A caller that only ever saw placeholders can still type a password or open an address with a token.
  if (typeof action.text === 'string') action.text = resolveSecrets(action.text);
  if (typeof action.url === 'string') action.url = resolveSecrets(action.url, encodeURIComponent);
  try {
    let driver = getPageDriver();
    if (!driver) {
      if (action.action !== 'goto') throw new AgentError(409, 'No page is open. Open one with "hermes page open <url>".');
      driver = await openPageDriver({ browserId: body?.browser ? String(body.browser) : undefined, show: Boolean(body?.show) });
    }
    return showReport(await driver.perform(action), query);
  } catch (err) {
    if (err instanceof DriverError) throw new AgentError(400, err.message);
    if (err instanceof AgentError) throw err;
    throw new AgentError(502, `The browser did not do it: ${(err as Error)?.message || err}`);
  }
};

const getScopePath = () => path.join(app.getPath('userData'), 'scope.json');

/** Exchanges made by probes: real traffic, kept in the capture, but not what the site's own pages send. */
const probeEntryIds = new Set<string>();
let probeRunning = false;
const PROBE_REQUEST_TIMEOUT_MS = 20_000;
const MAX_PROBE_REQUESTS = 2000;

const showSurface = (query: Query) => {
  const entries = selectEntries(getEntries(), queryOf(query)).filter((entry) => !probeEntryIds.has(entry.id));
  const endpoints = buildSurface(entries, { includeStatic: query.get('static') === '1' });
  const redactor = redactorFor(query);
  if (!redactor) return { scanned: entries.length, endpoints };
  // A value is hidden for what its field is called (password=…) as much as for what it looks like.
  const hide = (name: string, value: string) => {
    const shown = redactor.query(`${encodeURIComponent(name.replace(/^.*[.\]]/, '') || name)}=${encodeURIComponent(value)}`);
    const at = shown.indexOf('=');
    try {
      return decodeURIComponent(shown.slice(at + 1));
    } catch {
      return shown.slice(at + 1);
    }
  };
  return withHiddenCount(
    {
      scanned: entries.length,
      endpoints: endpoints.map((endpoint) => ({
        ...endpoint,
        path: redactor.text(endpoint.path),
        params: endpoint.params.map((param) => ({ ...param, example: hide(param.name, param.example) })),
      })),
    },
    redactor.values.size,
  );
};

const probeEntry = async (entry: ProxyEntry, body: any, query: Query, res: http.ServerResponse) => {
  if (!isHttpExchange(entry)) throw new AgentError(400, 'Only an HTTP request can be probed.');
  const host = (entry.host || '').toLowerCase();
  if (!isInScope(host, loadScope(getScopePath()))) {
    throw new AgentError(
      403,
      `${host} is not in scope. A probe sends attack payloads: add the host only if you are allowed to test it, with "hermes scope add ${host}".`,
    );
  }
  const checks = (Array.isArray(body.checks) ? body.checks : []).map((check: unknown) => String(check).toLowerCase());
  const unknown = checks.filter((check: string) => !(PROBE_CHECKS as readonly string[]).includes(check));
  if (unknown.length) throw new AgentError(400, `Unknown check ${unknown.join(', ')}. Checks: ${PROBE_CHECKS.join(', ')}.`);
  if (probeRunning) throw new AgentError(409, 'A probe is already running. Wait for it to end.');
  probeRunning = true;
  let gone = false;
  const onClose = () => {
    gone = true;
  };
  res.on('close', onClose);
  try {
    const maxRequests = Number(body.maxRequests) > 0 ? Number(body.maxRequests) : 0;
    const report = await runProbe(
      entry,
      async (overrides) => {
        try {
          const answer = await repeatEntryRequest(entry, { ...overrides, timeoutMs: PROBE_REQUEST_TIMEOUT_MS });
          probeEntryIds.add(answer.id);
          return answer;
        } catch {
          return null;
        }
      },
      {
        params: Array.isArray(body.params) ? body.params.map(String) : undefined,
        checks: checks as ProbeCheck[],
        maxRequests: maxRequests > MAX_PROBE_REQUESTS ? MAX_PROBE_REQUESTS : maxRequests,
        shouldStop: () => gone,
      },
    );
    const redactor = redactorFor(query);
    if (!redactor) return report;
    return withHiddenCount(
      {
        ...report,
        target: { ...report.target, url: redactor.url(report.target.url) },
        anomalies: report.anomalies.map((anomaly) => ({ ...anomaly, payload: redactor.text(anomaly.payload), evidence: redactor.text(anomaly.evidence) })),
      },
      redactor.values.size,
    );
  } finally {
    probeRunning = false;
    res.off('close', onClose);
  }
};

const getStatus = (query: Query) => {
  const caCertPath = getCaCertPath();
  return {
    version: app.getVersion(),
    pid: process.pid,
    ready: Boolean(caCertPath),
    headless,
    proxyUrl: `http://127.0.0.1:${getProxyPort()}`,
    proxyPort: getProxyPort(),
    /** Address other devices can use, when the proxy listens on all interfaces. */
    lanHost: listensOnAllInterfaces() ? getProxyHost() : null,
    caCertPath,
    capturePaused: isCapturePaused(),
    requests: getEntries().length,
    rules: getRules().length,
    capture: showCapture(summarizeCapture(getEntries()), redactorFor(query)),
  };
};

const applyRules = (nextRules: Rule[]) => {
  setRules(nextRules);
  try {
    persistRules(nextRules);
  } catch (err) {
    console.error('Failed to persist rules', err);
  }
  broadcastRulesUpdated(nextRules);
  return nextRules;
};

const findRule = (id: string) => {
  const rules = getRules();
  const exact = rules.filter((rule) => rule.id === id);
  const matches = exact.length ? exact : rules.filter((rule) => rule.id.endsWith(id) || rule.name === id);
  if (matches.length === 1) return matches[0];
  throw new AgentError(matches.length ? 409 : 404, matches.length ? `"${id}" matches several rules.` : `No rule "${id}".`);
};

/**
 * Resolves once `count` matching entries exist: recent ones already captured, or new ones as they arrive.
 *
 * Requests are recorded as soon as they start, so only settled ones count: a wait returns when the
 * response is there (or the request has failed), not when the request leaves.
 *
 * A failed TLS handshake has no method or path to match. It ends the wait early instead, when the
 * filter names its host: the awaited request cannot be captured, and timing out would not say why.
 */
const waitForEntries = (query: Query, res: http.ServerResponse) =>
  new Promise<{
    timedOut: boolean;
    entries: ReturnType<typeof summarizeEntry>[];
    blockedBy?: ReturnType<typeof summarizeEntry>;
    tlsFailures: ReturnType<typeof summarizeEntry>[];
  }>((resolve) => {
    const count = Math.max(1, intParam(query, 'count', 1));
    const timeoutMs = boundedIntParam(query, 'timeoutMs', DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS);
    const since = parseSince(query.get('since')) ?? Date.now();
    const filter = query.get('filter');
    const matches = buildEntryMatcher({ filter, since, noStatic: query.get('noStatic') === '1' });
    const settled = (entry: ProxyEntry) => !isPending(entry) && !isTlsFailure(entry);
    const matchesHost = buildHostMatcher(filter);
    const blocks = (entry: ProxyEntry) => isTlsFailure(entry) && Boolean(matchesHost?.(entry));

    const found = new Map<string, ProxyEntry>();
    const tlsFailures = new Map<string, ProxyEntry>();
    let blockedBy: ProxyEntry | null = null;
    // Stored newest first: go through what is already there oldest first.
    for (const entry of getEntries().slice().reverse()) {
      if (isTlsFailure(entry)) {
        if (entryTimeOf(entry) < since) continue;
        tlsFailures.set(entry.id, entry);
        if (!blockedBy && blocks(entry)) blockedBy = entry;
      } else if (settled(entry) && matches(entry)) {
        found.set(entry.id, entry);
      }
    }

    let timer: NodeJS.Timeout | null = null;
    const finish = (timedOut: boolean) => {
      if (timer) clearTimeout(timer);
      entryEvents.off('entry', onEntry);
      res.off('close', onClose);
      const redactor = redactorFor(query);
      const show = (entry: ProxyEntry) => showSummary(summarizeEntry(entry), redactor);
      resolve(
        withHiddenCount(
          {
            timedOut,
            entries: Array.from(found.values()).map(show),
            ...(blockedBy && found.size < count ? { blockedBy: show(blockedBy) } : {}),
            tlsFailures: Array.from(tlsFailures.values()).map(show),
          },
          redactor?.values.size ?? 0,
        ),
      );
    };
    // An exchange recorded while we wait counts even if it started before the wait did.
    const onEntry = (entry: ProxyEntry) => {
      if (isTlsFailure(entry)) {
        tlsFailures.set(entry.id, entry);
        if (blocks(entry)) {
          blockedBy = entry;
          finish(false);
        }
        return;
      }
      if (!settled(entry) || !matches(entry, { ignoreSince: true })) {
        found.delete(entry.id);
        return;
      }
      found.set(entry.id, entry);
      if (found.size >= count) finish(false);
    };
    const onClose = () => finish(true);

    if (found.size >= count || blockedBy) return finish(false);
    entryEvents.on('entry', onEntry);
    res.on('close', onClose);
    timer = setTimeout(() => finish(true), timeoutMs);
  });

/**
 * The capture summary of a time window, once requests still in flight have had a moment to end:
 * a program that just exited leaves requests that are aborted a few milliseconds later.
 */
const summarizeWhenSettled = (query: Query, res: http.ServerResponse) =>
  new Promise<ReturnType<typeof summarizeCapture>>((resolve) => {
    const since = parseSince(query.get('since'));
    const settleMs = boundedIntParam(query, 'settleMs', 0, MAX_SETTLE_MS);
    const hasPending = () =>
      getEntries().some((entry) => isPending(entry) && (since === null || entryTimeOf(entry) >= since));
    let timer: NodeJS.Timeout | null = null;
    const finish = () => {
      if (timer) clearTimeout(timer);
      entryEvents.off('entry', onEntry);
      res.off('close', finish);
      resolve(showCapture(summarizeCapture(getEntries(), since), redactorFor(query)));
    };
    const onEntry = () => {
      if (!hasPending()) finish();
    };
    if (!settleMs || !hasPending()) return finish();
    entryEvents.on('entry', onEntry);
    res.on('close', finish);
    timer = setTimeout(finish, settleMs);
  });

const route = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> => {
  const url = new URL(req.url || '/', 'http://hermes');
  const query = url.searchParams;
  const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const method = req.method || 'GET';
  const is = (verb: string, ...pattern: string[]) =>
    method === verb &&
    segments.length === pattern.length &&
    pattern.every((part, index) => part.startsWith(':') || part === segments[index]);

  if (is('GET', 'status')) return getStatus(query);

  if (is('GET', 'env')) {
    const caCertPath = getCaCertPath();
    if (!caCertPath) throw new AgentError(503, 'The proxy is still starting. Try again in a moment.');
    return { env: buildProxyEnv({ port: getProxyPort(), caCertPath }) };
  }

  if (is('GET', 'entries')) {
    const matched = selectEntries(getEntries(), queryOf(query));
    const limit = intParam(query, 'limit', 50);
    // Stored newest first; return the most recent `limit`, oldest first.
    const page = (limit > 0 ? matched.slice(0, limit) : matched).reverse();
    const redactor = redactorFor(query);
    return withHiddenCount(
      { total: getEntries().length, matched: matched.length, entries: page.map((entry) => showSummary(summarizeEntry(entry), redactor)) },
      redactor?.values.size ?? 0,
    );
  }

  if (is('DELETE', 'entries')) {
    const filter = query.get('filter');
    const since = query.get('since');
    if (!filter && !since) {
      const removed = getEntries().length;
      clearEntries();
      broadcastClearTraffic();
      return { removed };
    }
    const ids = selectEntries(getEntries(), queryOf(query)).map((entry) => entry.id);
    if (ids.length) deleteEntries(ids);
    return { removed: ids.length };
  }

  if (is('GET', 'wait')) return waitForEntries(query, res);

  if (is('GET', 'summary')) return summarizeWhenSettled(query, res);

  if (is('GET', 'entries', ':id')) {
    return showDetail(resolveEntry(getEntries(), segments[1]), query);
  }

  if (is('GET', 'entries', ':id', 'body')) {
    const entry = resolveEntry(getEntries(), segments[1]);
    const side = query.get('side') === 'request' ? 'request' : 'response';
    const text = getBodyText(entry, side);
    if (text === null) {
      throw new AgentError(415, `The ${side} body is binary and is not kept in full. Use "hermes export" for a HAR.`);
    }
    const redactor = redactorFor(query);
    if (!redactor) return { text };
    const headers = side === 'request' ? entry.requestHeaders : entry.responseHeaders;
    return withHiddenCount({ text: redactor.body(text, getHeaderValue(headers, 'content-type')) }, redactor.values.size);
  }

  if (is('GET', 'entries', ':id', 'curl')) {
    const entry = resolveEntry(getEntries(), segments[1]);
    if (!isHttpExchange(entry)) {
      throw new AgentError(400, `${isTlsFailure(entry) ? 'A failed TLS handshake has no request, it' : 'WebSocket connections'} cannot be exported as curl.`);
    }
    const redactor = redactorFor(query);
    if (!redactor) return { text: buildCurlCommand(entry) };
    return withHiddenCount({ text: buildCurlCommand(redactor.entry(entry)) }, redactor.values.size);
  }

  if (is('POST', 'entries', ':id', 'replay')) {
    const entry = resolveEntry(getEntries(), segments[1]);
    if (!isHttpExchange(entry)) {
      throw new AgentError(400, `${isTlsFailure(entry) ? 'A failed TLS handshake has no request, it' : 'WebSocket connections'} cannot be replayed.`);
    }
    const body = await readJsonBody(req);
    // A caller that only ever saw placeholders can still use the secrets: the values are put back here.
    const headerOverrides: Array<{ name: string; value: string }> = (Array.isArray(body.headers) ? body.headers : []).map(
      (header: { name?: unknown; value?: unknown }) => ({ name: String(header?.name ?? ''), value: resolveSecrets(String(header?.value ?? '')) }),
    );
    const removed = new Set<string>((Array.isArray(body.removeHeaders) ? body.removeHeaders : []).map((name: string) => String(name).toLowerCase()));
    const changesHeaders = headerOverrides.length > 0 || removed.size > 0;
    const contentType =
      headerOverrides.find((header) => header.name.toLowerCase() === 'content-type')?.value ?? getHeaderValue(entry.requestHeaders, 'content-type');
    const overrides = {
      url: typeof body.url === 'string' ? resolveSecrets(body.url, encodeURIComponent) : undefined,
      method: typeof body.method === 'string' ? body.method.toUpperCase() : undefined,
      body: typeof body.body === 'string' ? resolveSecrets(body.body, bodyEncoder(contentType)) : undefined,
      headers: changesHeaders
        ? mergeReplayHeaders(entry.requestHeaders, headerOverrides).filter((header) => !removed.has(header.name.toLowerCase()))
        : undefined,
    };
    try {
      return showDetail(await repeatEntryRequest(entry, overrides), query);
    } catch (err) {
      throw new AgentError(502, `Replay failed: ${(err as Error)?.message || err}`);
    }
  }

  if (is('GET', 'findings')) {
    const entries = selectEntries(getEntries(), queryOf(query));
    const captured = collectEntryIssues(entries, query.get('severity'));
    const redactor = redactorFor(query);
    const issues = redactor ? showIssues(captured, entries, redactor) : captured;
    const listed = issues.flatMap((issue) => issue.occurrences.slice(0, MAX_OCCURRENCES));
    const hidden = redactor ? countPlaceholders(listed.flatMap((occurrence) => [occurrence.url, occurrence.evidence])) : 0;
    if (query.get('format') === 'markdown') return withHiddenCount({ text: issuesToMarkdown(issues) }, hidden);
    return withHiddenCount(
      {
        scanned: entries.length,
        issues: issues.map((issue) => ({
          check: issue.check.id,
          severity: issue.check.severity,
          category: issue.check.category,
          title: issue.check.title,
          description: issue.check.description,
          host: issue.host,
          subject: issue.subject,
          count: issue.occurrences.length,
          occurrences: issue.occurrences.slice(0, MAX_OCCURRENCES),
        })),
      },
      hidden,
    );
  }

  if (is('GET', 'har')) {
    const entries = selectEntries(getEntries(), queryOf(query)).filter(isHttpExchange);
    const redactor = redactorFor(query);
    const har = buildHarLog(entries.slice().reverse().map((entry) => buildHarEntry(redactor ? redactor.entry(entry) : entry)));
    // A custom field, as HAR allows: a reader must be able to tell that this file is not the full capture.
    return redactor?.values.size ? { log: { ...har.log, _secretsHidden: redactor.values.size } } : har;
  }

  if (is('POST', 'har', 'import')) {
    const body = await readJsonBody(req);
    const filePath = String(body.path || '');
    if (!filePath || !path.isAbsolute(filePath)) throw new AgentError(400, 'An absolute file path is required.');
    if (!fs.existsSync(filePath)) throw new AgentError(404, `No such file: ${filePath}`);
    const before = getEntries().length;
    let imported = false;
    try {
      imported = importHarFromFile(filePath);
    } catch (err) {
      throw new AgentError(400, `Could not read HAR file: ${(err as Error)?.message || err}`);
    }
    if (!imported) throw new AgentError(400, 'The HAR file contains no entries.');
    return { imported: Math.max(0, getEntries().length - before) };
  }

  if (is('POST', 'capture')) {
    const body = await readJsonBody(req);
    setCapturePaused(Boolean(body.paused));
    broadcastCapturePaused(isCapturePaused());
    return { capturePaused: isCapturePaused() };
  }

  if (is('GET', 'rules')) return { rules: getRules() };

  if (is('POST', 'rules')) {
    const body = await readJsonBody(req);
    if (hasPlaceholder(JSON.stringify(body))) {
      throw new AgentError(
        400,
        'A rule cannot use a {{secret:N}} placeholder: rules are saved to disk and outlive the captured traffic. Use the value itself ("hermes request <id> --reveal" shows it).',
      );
    }
    // Either a full rule (as saved by the app) or the flat description the CLI builds.
    const draft = body.rule && typeof body.rule === 'object' ? body.rule : buildRuleFromSpec(body);
    const rules = getRules();
    const rule = normalizeRule({ ...draft, id: undefined }, rules.length);
    applyRules([...rules, rule]);
    return { rule };
  }

  if (is('PATCH', 'rules', ':id')) {
    const body = await readJsonBody(req);
    const target = findRule(segments[1]);
    const updated = { ...target, enabled: body.enabled !== false };
    applyRules(getRules().map((rule) => (rule === target ? updated : rule)));
    return { rule: updated };
  }

  if (is('DELETE', 'rules', ':id')) {
    const target = findRule(segments[1]);
    applyRules(getRules().filter((rule) => rule !== target));
    return { removed: target.id };
  }

  if (is('DELETE', 'rules')) {
    const removed = getRules().length;
    applyRules([]);
    return { removed };
  }

  if (is('GET', 'browsers')) {
    return { browsers: getInstalledBrowsers(true).map(({ id, name, family }) => ({ id, name, family })) };
  }

  if (is('POST', 'browsers', 'launch')) {
    const body = await readJsonBody(req);
    const result = await launchInstalledBrowser(String(body.id || ''));
    if (!result.ok) throw new AgentError(400, result.error || 'Could not open the browser.');
    return { ok: true };
  }

  if (is('GET', 'surface')) return showSurface(query);

  if (is('POST', 'entries', ':id', 'probe')) {
    return probeEntry(resolveEntry(getEntries(), segments[1]), await readJsonBody(req), query, res);
  }

  if (is('GET', 'scope')) return { scope: loadScope(getScopePath()) };

  if (is('POST', 'scope')) {
    const host = normalizeScopeHost(String((await readJsonBody(req)).host || ''));
    if (!host) throw new AgentError(400, 'A host is required: example.com, example.com:8443 or *.example.com.');
    const scope = loadScope(getScopePath());
    if (!scope.includes(host)) saveScope(getScopePath(), [...scope, host]);
    return { scope: loadScope(getScopePath()), added: host };
  }

  if (is('DELETE', 'scope', ':host')) {
    const host = normalizeScopeHost(segments[1]);
    const scope = loadScope(getScopePath());
    if (!host || !scope.includes(host)) throw new AgentError(404, `"${segments[1]}" is not in scope.`);
    saveScope(getScopePath(), scope.filter((line) => line !== host));
    return { scope: loadScope(getScopePath()), removed: host };
  }

  if (is('POST', 'page')) return runPageAction(await readJsonBody(req), query);

  if (is('GET', 'find')) {
    const text = query.get('text') || '';
    if (!text.trim()) throw new AgentError(400, 'Some text to look for is required.');
    const entries = selectEntries(getEntries(), queryOf(query));
    // Read as captured: a value hidden behind a placeholder could not be found otherwise.
    const { matches, more } = findText(entries, text, intParam(query, 'limit', 20) || 20);
    const redactor = redactorFor(query);
    return withHiddenCount(
      {
        scanned: entries.length,
        more,
        matches: matches.map((match) => ({
          ...showSummary(summarizeEntry(match.entry), redactor),
          where: match.where,
          paths: match.paths,
          morePaths: match.morePaths,
          snippet: redactor ? redactor.text(match.snippet) : match.snippet,
        })),
      },
      redactor?.values.size ?? 0,
    );
  }

  if (is('POST', 'quit')) {
    res.once('finish', () => setImmediate(() => app.quit()));
    return { ok: true };
  }

  throw new AgentError(404, `Unknown control endpoint: ${method} ${url.pathname}`);
};

const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
  const send = (status: number, payload: unknown) => {
    if (res.destroyed || res.writableEnded) return;
    const text = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };
  route(req, res).then(
    (payload) => send(200, payload),
    (err) => {
      if (err instanceof AgentError) return send(err.status, { error: err.message });
      console.error('Control API error', err);
      send(500, { error: (err as Error)?.message || 'Internal error' });
    },
  );
};

const isSocketAlive = (socketPath: string) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

/**
 * Starts the control API. Returns false (and leaves the other instance alone) when another
 * Hermes Proxy already owns the socket.
 */
export const startControlServer = async (options: { headless?: boolean } = {}) => {
  headless = Boolean(options.headless);
  const socketPath = getControlSocketPath();
  if (process.platform !== 'win32') {
    if (socketPath.startsWith(getControlDir())) {
      fs.mkdirSync(getControlDir(), { recursive: true, mode: 0o700 });
      fs.chmodSync(getControlDir(), 0o700);
    } else {
      fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    }
    if (fs.existsSync(socketPath)) {
      if (await isSocketAlive(socketPath)) {
        console.warn(`Another Hermes Proxy already serves ${socketPath}; the hermes CLI will talk to that one.`);
        return false;
      }
      fs.unlinkSync(socketPath);
    }
  }

  const nextServer = http.createServer(handle);
  // Waits can legitimately stay open for a long time.
  nextServer.requestTimeout = 0;
  nextServer.headersTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    nextServer.once('error', reject);
    nextServer.listen(socketPath, () => {
      nextServer.off('error', reject);
      resolve();
    });
  });
  if (process.platform !== 'win32') fs.chmodSync(socketPath, 0o600);
  server = nextServer;
  listeningPath = socketPath;
  console.log(`Hermes Proxy control API listening on ${socketPath}`);
  return true;
};

export const stopControlServer = () => {
  if (!server) return;
  server.close();
  server.closeAllConnections?.();
  server = null;
  if (listeningPath && process.platform !== 'win32') {
    try {
      fs.unlinkSync(listeningPath);
    } catch {
      // Already gone.
    }
  }
  listeningPath = null;
};
