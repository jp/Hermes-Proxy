/**
 * Views of captured traffic for the control API and the `hermes` CLI: compact summaries,
 * size-capped details, time windows. No Electron imports, so it can be unit tested.
 */
import type { FailureReason, HeaderMap, ProxyEntry, Rule } from './types';
import type { ProxyEntry as UiProxyEntry } from '../../../src/types';
import { isCertificateRefusal, isFailed, isPending, isTlsFailure } from '../../../src/utils/capture';
import { isStaticAsset, matchesFilter, parseFilter } from '../../../src/utils/filter';
import { CHECKS, collectIssues, getEntryFindings, getEntryMaxSeverity, isSeverity, severityRank } from '../../../src/utils/findings';
import { buildEntryUrl } from './entries';
import { getHeaderValue } from './http';

// The renderer's entry type describes the same objects (they are sent to it as-is over IPC).
const asUi = (entry: ProxyEntry) => entry as unknown as UiProxyEntry;

export class AgentError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "30s", "5m", "2h" (ago), an ISO date or epoch milliseconds, as epoch milliseconds. */
export const parseSince = (value: string | null | undefined, now = Date.now()): number | null => {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const relative = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i.exec(text);
  if (relative) return now - Number(relative[1]) * DURATION_UNITS[relative[2].toLowerCase()];
  if (/^\d{11,}$/.test(text)) return Number(text);
  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) return parsed;
  throw new AgentError(400, `Invalid time "${text}". Use a duration such as 30s, 5m or 2h, or an ISO date.`);
};

/** When the exchange last progressed: completion time when known, start time otherwise. */
export const entryTime = (entry: ProxyEntry) => {
  const candidates = [entry.responseEndAt, entry.responseStartAt, entry.requestEndAt, entry.requestStartAt];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  }
  const parsed = entry.timestamp ? Date.parse(String(entry.timestamp)) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
};

export interface EntryQuery {
  filter?: string | null;
  since?: number | null;
  noStatic?: boolean;
}

export const buildEntryMatcher = (query: EntryQuery = {}) => {
  const terms = parseFilter(query.filter || '');
  const since = typeof query.since === 'number' ? query.since : null;
  return (entry: ProxyEntry, options: { ignoreSince?: boolean } = {}) => {
    if (since !== null && !options.ignoreSince && entryTime(entry) < since) return false;
    if (query.noStatic && isStaticAsset(asUi(entry))) return false;
    return matchesFilter(asUi(entry), terms);
  };
};

/**
 * A failed TLS handshake has a host and nothing else to match on. This tells whether it concerns
 * the host a filter names (through its `host:` terms). Null when the filter names no host.
 */
export const buildHostMatcher = (filter: string | null | undefined) => {
  const hostTerms = parseFilter(filter || '').filter((term) => term.field === 'host');
  if (!hostTerms.some((term) => !term.negate)) return null;
  return (entry: ProxyEntry) => matchesFilter(asUi(entry), hostTerms);
};

/** Matching entries, in the order given (the app stores newest first). */
export const selectEntries = (entries: ProxyEntry[], query: EntryQuery = {}) => {
  const matches = buildEntryMatcher(query);
  return entries.filter((entry) => matches(entry));
};

export interface EntrySummary {
  id: string;
  time: string | null;
  /** 'tls': a TLS handshake the client gave up on. No request was seen, `url` is only the host. */
  kind: 'http' | 'websocket' | 'tls';
  method: string;
  status: number | null;
  url: string;
  type: string;
  requestSize: number;
  responseSize: number;
  durationMs: number | null;
  /** Only when not complete: 'pending' (no outcome yet) or 'failed' (no response from the server). */
  state?: 'pending' | 'failed';
  failure?: FailureReason;
  /** For kind 'tls': failed handshakes folded into this entry. */
  attempts?: number;
  error?: string;
  severity?: string;
  webSocketState?: string;
  webSocketMessages?: number;
}

export const summarizeEntry = (entry: ProxyEntry): EntrySummary => {
  const isWebSocket = entry.kind === 'websocket';
  const summary: EntrySummary = {
    id: entry.id,
    time: entry.timestamp ? String(entry.timestamp) : null,
    kind: isWebSocket ? 'websocket' : isTlsFailure(entry) ? 'tls' : 'http',
    method: isWebSocket ? 'WS' : entry.method,
    status: typeof entry.status === 'number' ? entry.status : null,
    url: buildEntryUrl(entry),
    type: getHeaderValue(entry.responseHeaders, 'content-type').split(';')[0].trim(),
    requestSize: entry.requestBodySize || 0,
    responseSize: entry.responseBodySize || 0,
    durationMs: typeof entry.durationMs === 'number' ? Math.round(entry.durationMs) : null,
  };
  if (isPending(entry)) summary.state = 'pending';
  else if (isFailed(entry)) summary.state = 'failed';
  if (entry.failure) summary.failure = entry.failure;
  if (isTlsFailure(entry)) summary.attempts = entry.tlsAttempts ?? 1;
  if (entry.error) summary.error = entry.error;
  const severity = getEntryMaxSeverity(asUi(entry));
  if (severity) summary.severity = severity;
  if (isWebSocket) {
    summary.webSocketState = entry.webSocketState;
    summary.webSocketMessages = entry.webSocketMessageCount ?? entry.webSocketMessages?.length ?? 0;
  }
  return summary;
};

/**
 * Finds an entry by id, or by a fragment that starts or ends exactly one id
 * (the CLI lists the last 8 characters).
 */
export const resolveEntry = (entries: ProxyEntry[], idOrFragment: string): ProxyEntry => {
  const needle = String(idOrFragment || '').trim();
  if (!needle) throw new AgentError(400, 'Missing request id.');
  const exact = entries.find((entry) => entry.id === needle);
  if (exact) return exact;
  const matches = entries.filter((entry) => entry.id.endsWith(needle) || entry.id.startsWith(needle));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new AgentError(409, `"${needle}" matches ${matches.length} requests. Use a longer id.`);
  }
  throw new AgentError(404, `No captured request with id "${needle}". It may have been cleared or pushed out of history.`);
};

/**
 * What happened to the traffic of a time window: how much was captured, what failed, and which hosts
 * could not be decrypted. This is what tells "the program made no requests" apart from "its requests
 * never became readable".
 */
export interface CaptureSummary {
  since: string | null;
  /** Requests and WebSocket connections seen (failed TLS handshakes are not requests). */
  requests: number;
  completed: number;
  pending: number;
  failed: number;
  /** HTTPS / WSS exchanges that were decrypted: proof that at least one client trusts the Hermes CA. */
  decryptedTls: number;
  hosts: Array<{ host: string; requests: number }>;
  failures: Array<{ id: string; method: string; url: string; failure: FailureReason | null; error: string }>;
  /** Hosts whose TLS handshake the client gave up on. `requests` counts what was still captured for that host. */
  tlsFailures: Array<{ host: string; failure: FailureReason; attempts: number; requests: number; certificateRefused: boolean }>;
}

const MAX_SUMMARY_HOSTS = 8;
const MAX_SUMMARY_FAILURES = 10;

const hostOnly = (host: string) => host.replace(/:\d+$/, '').toLowerCase();

export const summarizeCapture = (entries: ProxyEntry[], since: number | null = null): CaptureSummary => {
  const inWindow = entries.filter((entry) => since === null || entryTime(entry) >= since);
  const exchanges = inWindow.filter((entry) => !isTlsFailure(entry));
  const requestsByHost = new Map<string, number>();
  for (const entry of exchanges) requestsByHost.set(entry.host, (requestsByHost.get(entry.host) || 0) + 1);
  const requestsByHostName = new Map<string, number>();
  for (const [host, count] of requestsByHost) {
    requestsByHostName.set(hostOnly(host), (requestsByHostName.get(hostOnly(host)) || 0) + count);
  }

  const tlsByHost = new Map<string, CaptureSummary['tlsFailures'][number]>();
  for (const entry of inWindow) {
    if (!isTlsFailure(entry) || !entry.failure) continue;
    const key = `${entry.host}|${entry.failure}`;
    const existing = tlsByHost.get(key);
    if (existing) existing.attempts += entry.tlsAttempts ?? 1;
    else {
      tlsByHost.set(key, {
        host: entry.host,
        failure: entry.failure,
        attempts: entry.tlsAttempts ?? 1,
        requests: requestsByHostName.get(hostOnly(entry.host)) || 0,
        certificateRefused: isCertificateRefusal(entry.failure),
      });
    }
  }

  const failed = exchanges.filter((entry) => isFailed(entry));
  return {
    since: since === null ? null : new Date(since).toISOString(),
    requests: exchanges.length,
    completed: exchanges.filter((entry) => !isFailed(entry) && !isPending(entry)).length,
    pending: exchanges.filter((entry) => isPending(entry)).length,
    failed: failed.length,
    // Any HTTPS exchange at all means the handshake worked and the request was read.
    decryptedTls: exchanges.filter((entry) => /^(https|wss):?$/i.test(entry.protocol || '')).length,
    hosts: Array.from(requestsByHost, ([host, requests]) => ({ host, requests }))
      .sort((a, b) => b.requests - a.requests || a.host.localeCompare(b.host))
      .slice(0, MAX_SUMMARY_HOSTS),
    // Stored newest first: report the oldest first.
    failures: failed
      .slice(0, MAX_SUMMARY_FAILURES)
      .reverse()
      .map((entry) => ({
        id: entry.id,
        method: entry.kind === 'websocket' ? 'WS' : entry.method,
        url: buildEntryUrl(entry),
        failure: entry.failure ?? null,
        error: entry.error || '',
      })),
    tlsFailures: Array.from(tlsByHost.values()).sort((a, b) => b.attempts - a.attempts || a.host.localeCompare(b.host)),
  };
};

export interface BodyView {
  /** Decoded size in bytes when known, captured size otherwise. */
  size: number;
  binary: boolean;
  truncated: boolean;
  /** Content-Encoding the body was decoded from, if any. */
  encoding?: string;
  text?: string;
}

const truncate = (text: string, maxBytes: number) =>
  maxBytes > 0 && text.length > maxBytes ? { text: text.slice(0, maxBytes), truncated: true } : { text, truncated: false };

const buildBodyView = (
  raw: string | undefined,
  decoded: string | null | undefined,
  binaryPreview: string | null | undefined,
  rawSize: number | undefined,
  decodedSize: number | null | undefined,
  encoding: string | null | undefined,
  maxBytes: number,
): BodyView => {
  const full = decoded || raw || '';
  const view: BodyView = {
    size: decodedSize ?? rawSize ?? Buffer.byteLength(full),
    binary: Boolean(binaryPreview),
    truncated: false,
  };
  if (encoding) view.encoding = encoding;
  if (view.binary) return view;
  const { text, truncated } = truncate(full, maxBytes);
  view.text = text;
  view.truncated = truncated;
  return view;
};

export const DEFAULT_MAX_BODY_BYTES = 4000;
const MAX_WEBSOCKET_MESSAGES = 50;

/**
 * How an entry is shown: as captured, or through a copy with its secrets hidden. Facts about the
 * exchange (sizes, findings) always come from the captured entry.
 */
export interface EntryView {
  shown: ProxyEntry;
  /** Applied to the evidence line of each finding. */
  evidence: (text: string) => string;
}

/**
 * Everything about one exchange, with bodies capped at `maxBytes` characters (0 for no cap).
 * The cap is applied to what is shown, so that it never cuts a secret in two before it is hidden.
 */
export const buildEntryDetail = (entry: ProxyEntry, maxBytes = DEFAULT_MAX_BODY_BYTES, view?: EntryView) => {
  const shown = view?.shown ?? entry;
  const messages = shown.webSocketMessages || [];
  return {
    ...summarizeEntry(entry),
    url: buildEntryUrl(shown),
    ...(shown.error ? { error: shown.error } : {}),
    requestHttpVersion: entry.requestHttpVersion || null,
    responseHttpVersion: entry.responseHttpVersion || null,
    requestHeaders: shown.requestHeaders || {},
    responseHeaders: shown.responseHeaders || {},
    requestBody: buildBodyView(
      shown.requestBody,
      shown.requestDecodedBody,
      entry.requestBodyBinaryPreview,
      entry.requestBodySize,
      entry.requestDecodedSize,
      entry.requestEncoding,
      maxBytes,
    ),
    responseBody: buildBodyView(
      shown.responseBody,
      shown.responseDecodedBody,
      entry.responseBodyBinaryPreview,
      entry.responseBodySize,
      entry.responseDecodedSize,
      entry.responseEncoding,
      maxBytes,
    ),
    timings: {
      sendMs: entry.timingSendMs ?? null,
      waitMs: entry.timingWaitMs ?? null,
      receiveMs: entry.timingReceiveMs ?? null,
    },
    findings: getEntryFindings(asUi(entry)).map((finding) => ({
      check: finding.checkId,
      severity: CHECKS[finding.checkId].severity,
      title: CHECKS[finding.checkId].title,
      subject: finding.subject,
      evidence: view ? view.evidence(finding.evidence) : finding.evidence,
    })),
    ...(entry.kind === 'websocket'
      ? {
          webSocket: {
            state: entry.webSocketState || null,
            closeCode: entry.webSocketCloseCode ?? null,
            closeReason: entry.webSocketCloseReason ?? null,
            messageCount: entry.webSocketMessageCount ?? messages.length,
            /** The most recent messages, oldest first. */
            messages: messages.slice(-MAX_WEBSOCKET_MESSAGES).map((message) => {
              const { text, truncated } = message.isBinary
                ? { text: undefined, truncated: false }
                : truncate(message.content, maxBytes);
              return {
                direction: message.direction,
                time: message.timestamp ? new Date(message.timestamp).toISOString() : null,
                size: message.size,
                binary: message.isBinary,
                truncated,
                ...(text !== undefined ? { text } : {}),
              };
            }),
          },
        }
      : {}),
  };
};

export type EntryDetail = ReturnType<typeof buildEntryDetail>;

/** The untruncated body text of one side of an exchange; `null` when it is binary. */
export const getBodyText = (entry: ProxyEntry, side: 'request' | 'response') => {
  const binary = side === 'request' ? entry.requestBodyBinaryPreview : entry.responseBodyBinaryPreview;
  if (binary) return null;
  return side === 'request'
    ? entry.requestDecodedBody || entry.requestBody || ''
    : entry.responseDecodedBody || entry.responseBody || '';
};

/** Security findings grouped into issues, optionally only those at or above a severity. */
export const collectEntryIssues = (entries: ProxyEntry[], minSeverity?: string | null) => {
  const issues = collectIssues(entries.map(asUi));
  const wanted = String(minSeverity || '').toLowerCase();
  if (!wanted) return issues;
  if (!isSeverity(wanted)) throw new AgentError(400, `Invalid severity "${minSeverity}". Use high, medium, low or info.`);
  return issues.filter((issue) => severityRank(issue.check.severity) >= severityRank(wanted));
};

/**
 * Environment variables that send a command's traffic through the proxy and make the
 * common HTTP stacks (curl, OpenSSL, Python requests, Node, Git, AWS CLI...) trust its CA.
 */
export const buildProxyEnv = ({ port, caCertPath }: { port: number; caCertPath: string | null }) => {
  const proxyUrl = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    // Node only honours the proxy variables above when asked to (Node 22.21+ / 24+).
    NODE_USE_ENV_PROXY: '1',
  };
  if (caCertPath) {
    Object.assign(env, {
      SSL_CERT_FILE: caCertPath,
      CURL_CA_BUNDLE: caCertPath,
      REQUESTS_CA_BUNDLE: caCertPath,
      NODE_EXTRA_CA_CERTS: caCertPath,
      GIT_SSL_CAINFO: caCertPath,
      AWS_CA_BUNDLE: caCertPath,
      DENO_CERT: caCertPath,
    });
  }
  return env;
};

/** The header list a replay should send: the captured headers with the given ones set or replaced. */
export const mergeReplayHeaders = (headers: HeaderMap, overrides: Array<{ name: string; value: string }>) => {
  const replaced = new Set(overrides.map((override) => override.name.toLowerCase()));
  const kept = Object.entries(headers || {})
    .filter(([name, value]) => typeof value !== 'undefined' && !replaced.has(name.toLowerCase()))
    .map(([name, value]) => ({ name, value: Array.isArray(value) ? value.join(', ') : String(value ?? '') }));
  return [...kept, ...overrides];
};

export interface RuleSpec {
  name?: string;
  methods?: string[];
  hosts?: string[];
  urls?: string[];
  headers?: Array<{ name: string; value: string }>;
  delayMs?: number;
  setHeaders?: Array<{ name: string; value: string }>;
  respond?: { statusCode?: number; headers?: Array<{ name: string; value: string }>; body?: string };
  close?: boolean;
}

/** Turns the flat description the CLI sends into a rule (still to be normalized). */
export const buildRuleFromSpec = (spec: RuleSpec): Partial<Rule> => {
  const actionCount = [spec.delayMs !== undefined, Boolean(spec.setHeaders?.length), Boolean(spec.respond), Boolean(spec.close)]
    .filter(Boolean).length;
  if (actionCount !== 1) {
    throw new AgentError(400, 'A rule needs exactly one action: a delay, request headers to set, a response to return, or close.');
  }
  const type = spec.close ? 'close' : spec.respond ? 'overrideResponse' : spec.setHeaders?.length ? 'overrideHeaders' : 'delay';
  if (type === 'delay' && !(Number(spec.delayMs) >= 0)) throw new AgentError(400, 'Invalid delay.');
  const hasMatch = [spec.methods, spec.hosts, spec.urls, spec.headers].some((list) => list && list.length > 0);
  if (!hasMatch) throw new AgentError(400, 'A rule needs at least one match condition (method, host, URL or header).');
  return {
    name: spec.name || `${type} ${[...(spec.hosts || []), ...(spec.urls || [])].join(' ') || 'rule'}`.trim(),
    enabled: true,
    match: {
      methods: spec.methods || [],
      hosts: spec.hosts || [],
      urls: spec.urls || [],
      headers: spec.headers || [],
    },
    actions: {
      type,
      delayMs: type === 'delay' ? Number(spec.delayMs) : 0,
      overrideHeaders: type === 'overrideHeaders' ? spec.setHeaders || [] : [],
      overrideResponse: {
        statusCode: spec.respond?.statusCode ?? 200,
        headers: spec.respond?.headers || [],
        body: spec.respond?.body || '',
      },
    },
  };
};
