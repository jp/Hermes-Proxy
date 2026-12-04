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
import { getInstalledBrowsers, launchInstalledBrowser } from './browser-launcher';
import { buildCurlCommand } from './commands';
import { getControlDir, getControlSocketPath } from './control-path';
import { buildHarEntry } from './entries';
import { buildHarLog, importHarFromFile } from './har';
import { repeatEntryRequest } from './replay';
import { normalizeRule, persistRules } from './rules';
import {
  clearEntries,
  getCaCertPath,
  getEntries,
  getProxyHost,
  getProxyPort,
  getProxySettings,
  getRules,
  isCapturePaused,
  setCapturePaused,
  setRules,
} from './state';
import type { ProxyEntry, Rule } from './types';
import { isHttpExchange, isPending, isTlsFailure } from '../../../src/utils/capture';
import { issuesToMarkdown } from '../../../src/utils/findings';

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

const getStatus = () => {
  const settings = getProxySettings();
  const caCertPath = getCaCertPath();
  return {
    version: app.getVersion(),
    pid: process.pid,
    ready: Boolean(caCertPath),
    headless,
    proxyUrl: `http://127.0.0.1:${getProxyPort()}`,
    proxyPort: getProxyPort(),
    /** Address other devices can use, when the proxy listens on all interfaces. */
    lanHost: settings.listenOnAllInterfaces ? getProxyHost() : null,
    caCertPath,
    capturePaused: isCapturePaused(),
    requests: getEntries().length,
    rules: getRules().length,
    capture: summarizeCapture(getEntries()),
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
    const timeoutMs = Math.min(MAX_WAIT_TIMEOUT_MS, intParam(query, 'timeoutMs', DEFAULT_WAIT_TIMEOUT_MS));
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
      resolve({
        timedOut,
        entries: Array.from(found.values()).map(summarizeEntry),
        ...(blockedBy && found.size < count ? { blockedBy: summarizeEntry(blockedBy) } : {}),
        tlsFailures: Array.from(tlsFailures.values()).map(summarizeEntry),
      });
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
    const settleMs = Math.min(MAX_SETTLE_MS, intParam(query, 'settleMs', 0));
    const hasPending = () =>
      getEntries().some((entry) => isPending(entry) && (since === null || entryTimeOf(entry) >= since));
    let timer: NodeJS.Timeout | null = null;
    const finish = () => {
      if (timer) clearTimeout(timer);
      entryEvents.off('entry', onEntry);
      res.off('close', finish);
      resolve(summarizeCapture(getEntries(), since));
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

  if (is('GET', 'status')) return getStatus();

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
    return { total: getEntries().length, matched: matched.length, entries: page.map(summarizeEntry) };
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
    const entry = resolveEntry(getEntries(), segments[1]);
    return buildEntryDetail(entry, intParam(query, 'maxBytes', DEFAULT_MAX_BODY_BYTES));
  }

  if (is('GET', 'entries', ':id', 'body')) {
    const entry = resolveEntry(getEntries(), segments[1]);
    const side = query.get('side') === 'request' ? 'request' : 'response';
    const text = getBodyText(entry, side);
    if (text === null) {
      throw new AgentError(415, `The ${side} body is binary and is not kept in full. Use "hermes export" for a HAR.`);
    }
    return { text };
  }

  if (is('GET', 'entries', ':id', 'curl')) {
    const entry = resolveEntry(getEntries(), segments[1]);
    if (!isHttpExchange(entry)) {
      throw new AgentError(400, `${isTlsFailure(entry) ? 'A failed TLS handshake has no request, it' : 'WebSocket connections'} cannot be exported as curl.`);
    }
    return { text: buildCurlCommand(entry) };
  }

  if (is('POST', 'entries', ':id', 'replay')) {
    const entry = resolveEntry(getEntries(), segments[1]);
    if (!isHttpExchange(entry)) {
      throw new AgentError(400, `${isTlsFailure(entry) ? 'A failed TLS handshake has no request, it' : 'WebSocket connections'} cannot be replayed.`);
    }
    const body = await readJsonBody(req);
    const headerOverrides = Array.isArray(body.headers) ? body.headers : [];
    const removed = new Set<string>((Array.isArray(body.removeHeaders) ? body.removeHeaders : []).map((name: string) => String(name).toLowerCase()));
    const changesHeaders = headerOverrides.length > 0 || removed.size > 0;
    try {
      const replayed = await repeatEntryRequest(entry, {
        url: typeof body.url === 'string' ? body.url : undefined,
        method: typeof body.method === 'string' ? body.method.toUpperCase() : undefined,
        body: typeof body.body === 'string' ? body.body : undefined,
        headers: changesHeaders
          ? mergeReplayHeaders(entry.requestHeaders, headerOverrides).filter((header) => !removed.has(header.name.toLowerCase()))
          : undefined,
      });
      return buildEntryDetail(replayed, intParam(query, 'maxBytes', DEFAULT_MAX_BODY_BYTES));
    } catch (err) {
      throw new AgentError(502, `Replay failed: ${(err as Error)?.message || err}`);
    }
  }

  if (is('GET', 'findings')) {
    const entries = selectEntries(getEntries(), queryOf(query));
    const issues = collectEntryIssues(entries, query.get('severity'));
    if (query.get('format') === 'markdown') return { text: issuesToMarkdown(issues) };
    return {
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
        occurrences: issue.occurrences.slice(0, 10),
      })),
    };
  }

  if (is('GET', 'har')) {
    const entries = selectEntries(getEntries(), queryOf(query)).filter(isHttpExchange);
    return buildHarLog(entries.slice().reverse().map((entry) => buildHarEntry(entry)));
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
