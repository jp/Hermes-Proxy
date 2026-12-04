import path from 'path';
import { app } from 'electron';
import { getLocal } from 'mockttp';
import { buildEntry, newEntryId } from './entries';
import { ensureHermesCa } from './ca';
import { createTlsFailureTracker, describeAbort, describeUpstreamFailure } from './failures';
import { broadcastCaReady, broadcastEndpointReady, broadcastEntry, broadcastPortReady } from './broadcast';
import { HERMES_HOSTNAME } from './browsers';
import { buildLandingResponse, isHermesHost } from './landing';
import { PROXY_PORT_START } from './constants';
import { applyHeaderOverrides } from './headers';
import { LOOPBACK, bindProxyTo, getBoundAddress, getLocalNetworkIp, isPortInUse } from './network';
import { buildRuleShortCircuitResponse, matchRule } from './rules';
import type { EntryState, FailureReason, ProxyEntry, WebSocketFrame } from './types';
import {
  getEntryById,
  getProxyInstance,
  getProxyPort,
  getProxySettings,
  getRules,
  setCaCertPath,
  hasEntry,
  setProxyHost,
  listensOnAllInterfaces,
  setProxyInstance,
  setProxyPort,
} from './state';

/** How long a response may stay in progress before its status is shown on the still-pending entry. */
const SLOW_RESPONSE_MS = 250;

/** A request Hermes has seen and not yet settled: its entry is `pending` until a response, an abort or a failure. */
interface PendingExchange {
  requestId: string;
  entryId: string;
  target: URL;
  request: any;
  requestBody: Buffer;
  /** Request headers a rule replaced, known for sure once the exchange has settled. */
  headersOverride: Array<{ name: string; value: string }> | null;
  requestStartAt: number | null;
  requestEndAt: number | null;
  /** Status and headers, once the response has started. */
  responseHead: { status: number | null; headers: Record<string, string | string[]>; httpVersion: string | null; startAt: number | null } | null;
  /** False when the pending entry was dropped because capture was paused. */
  recorded: boolean;
  slowResponseTimer: NodeJS.Timeout | null;
}

const normalizeHeaders = (headers: any) => {
  if (!headers) return {};
  if (Array.isArray(headers)) {
    return headers.reduce<Record<string, string | string[]>>((acc, header) => {
      const name = String(header?.name || '').trim();
      if (!name) return acc;
      const value = String(header?.value ?? '');
      const existing = acc[name];
      if (existing) {
        acc[name] = Array.isArray(existing) ? [...existing, value] : [String(existing), value];
      } else {
        acc[name] = value;
      }
      return acc;
    }, {});
  }
  if (headers instanceof Map) {
    const result: Record<string, string | string[]> = {};
    headers.forEach((value, key) => {
      result[String(key)] = Array.isArray(value) ? value.map(String) : String(value ?? '');
    });
    return result;
  }
  if (typeof headers === 'object') return headers as Record<string, string | string[]>;
  return {};
};

const toEpochMs = (value: unknown) => {
  if (typeof value === 'number') return value;
  if (value instanceof Date) return value.getTime();
  return null;
};

const toEventEpochMs = (timingEvents: any, key: string) => {
  const eventValue = timingEvents?.[key];
  if (typeof eventValue !== 'number') return null;

  return toMonotonicEpochMs(timingEvents, eventValue);
};

const toMonotonicEpochMs = (timingEvents: any, eventValue: unknown) => {
  if (typeof eventValue !== 'number') return null;

  const startTime = toEpochMs(timingEvents?.startTime);
  const startTimestamp = typeof timingEvents?.startTimestamp === 'number' ? timingEvents.startTimestamp : null;

  if (typeof startTime === 'number' && typeof startTimestamp === 'number') {
    return Math.round(startTime + (eventValue - startTimestamp));
  }

  return Math.round(eventValue);
};

const firstHeaderValue = (value: unknown) => {
  if (Array.isArray(value)) return value[0] ? String(value[0]) : '';
  if (typeof value === 'undefined' || value === null) return '';
  return String(value);
};

const toAbsoluteRequestUrl = (request: any, headers: Record<string, unknown>) => {
  const rawUrl = String(request?.url || '').trim();
  if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
    return rawUrl;
  }

  const protocolRaw = String(request?.protocol || '').replace(':', '').toLowerCase();
  const protocol = protocolRaw === 'https' ? 'https' : 'http';
  const hostHeader = firstHeaderValue(headers[':authority']) || firstHeaderValue(headers.host);

  if (hostHeader && rawUrl.startsWith('/')) {
    return `${protocol}://${hostHeader}${rawUrl}`;
  }

  return rawUrl;
};

const toWebSocketTargetUrl = (request: any, headers: Record<string, unknown>) => {
  const absoluteUrl = toAbsoluteRequestUrl(request, headers);
  if (!absoluteUrl) return null;

  try {
    const target = new URL(absoluteUrl);
    if (target.protocol === 'https:') {
      target.protocol = 'wss:';
    } else if (target.protocol === 'http:') {
      target.protocol = 'ws:';
    }
    return target;
  } catch (err) {
    return null;
  }
};

const buildWebSocketFrame = (message: any): WebSocketFrame => {
  const contentBuffer = Buffer.from(message?.content ?? []);
  const isBinary = Boolean(message?.isBinary);

  return {
    id: `${String(message?.streamId ?? 'ws')}-${String(message?.direction ?? 'sent')}-${Math.round(message?.eventTimestamp ?? Date.now())}-${Math.random().toString(16).slice(2)}`,
    direction: message?.direction === 'received' ? 'received' : 'sent',
    content: isBinary ? contentBuffer.toString('base64') : contentBuffer.toString('utf8'),
    encoding: isBinary ? 'base64' : 'utf8',
    isBinary,
    size: contentBuffer.length,
    timestamp: toMonotonicEpochMs(message?.timingEvents, message?.eventTimestamp),
  };
};

const computeDurationMs = (startAt: number | null | undefined, endAt: number | null | undefined) => {
  if (typeof startAt !== 'number' || typeof endAt !== 'number') return null;
  return Math.max(0, endAt - startAt);
};

const getWebSocketTargetFromEntry = (entry: ProxyEntry) => {
  if (entry.url) {
    try {
      return new URL(entry.url);
    } catch (err) {
      // Fall through to reconstruct from structured fields below.
    }
  }

  return new URL(`${entry.protocol || 'ws:'}//${entry.host}${entry.path}${entry.query || ''}`);
};

const createWebSocketEntry = ({
  entryId,
  target,
  request,
  status,
  responseHeaders,
  responseHttpVersion,
  requestStartAt,
  requestEndAt,
  responseStartAt,
  responseEndAt,
  state,
  messages,
  closeCode,
  closeReason,
}: {
  entryId: string;
  target: URL;
  request: {
    method?: string;
    headers?: ProxyEntry['requestHeaders'];
    httpVersion?: string;
  };
  status?: number | null;
  responseHeaders?: ProxyEntry['responseHeaders'];
  responseHttpVersion?: string | null;
  requestStartAt?: number | null;
  requestEndAt?: number | null;
  responseStartAt?: number | null;
  responseEndAt?: number | null;
  state: 'connecting' | 'open' | 'closed';
  messages?: WebSocketFrame[];
  closeCode?: number | null;
  closeReason?: string | null;
}): ProxyEntry => {
  const lastMessageAt = messages?.length ? messages[messages.length - 1]?.timestamp ?? null : null;
  const latestAt = responseEndAt ?? lastMessageAt ?? responseStartAt ?? requestEndAt ?? requestStartAt ?? null;
  const durationMs = computeDurationMs(requestStartAt, latestAt);
  const receiveEndAt = responseEndAt ?? lastMessageAt ?? responseStartAt ?? null;
  const base = buildEntry({
    target,
    request,
    status,
    responseHeaders,
    requestBody: Buffer.alloc(0),
    responseBody: Buffer.alloc(0),
    responseHttpVersion,
    durationMs,
    requestStartAt,
    requestEndAt,
    responseStartAt,
    responseEndAt: receiveEndAt,
  });

  return {
    ...base,
    id: entryId,
    kind: 'websocket',
    webSocketState: state,
    webSocketStreamId: entryId,
    webSocketMessages: messages ?? [],
    webSocketMessageCount: messages?.length ?? 0,
    webSocketCloseCode: closeCode ?? null,
    webSocketCloseReason: closeReason ?? null,
    responseEndAt: receiveEndAt,
    timingReceiveMs: computeDurationMs(responseStartAt, receiveEndAt),
  };
};

const applyGlobalMockttpBodyLimit = (limitBytes: number) => {
  const boundedLimitBytes = Math.max(1, Math.floor(limitBytes));
  const bufferUtils = require('mockttp/dist/util/buffer-utils') as {
    streamToBuffer: (input: unknown, maxSize?: number) => unknown;
    __hermesOriginalStreamToBuffer?: (input: unknown, maxSize?: number) => unknown;
    __hermesBodyLimitBytes?: number;
  };

  if (!bufferUtils.__hermesOriginalStreamToBuffer) {
    bufferUtils.__hermesOriginalStreamToBuffer = bufferUtils.streamToBuffer;
    bufferUtils.streamToBuffer = (input: unknown, maxSize?: number) => {
      const configuredLimit =
        typeof bufferUtils.__hermesBodyLimitBytes === 'number' ? bufferUtils.__hermesBodyLimitBytes : boundedLimitBytes;
      const requestedLimit = typeof maxSize === 'number' && Number.isFinite(maxSize) ? maxSize : configuredLimit;
      const effectiveLimit = Math.max(1, Math.min(requestedLimit, configuredLimit));
      return bufferUtils.__hermesOriginalStreamToBuffer!(input, effectiveLimit);
    };
  }

  bufferUtils.__hermesBodyLimitBytes = boundedLimitBytes;
};

export const startMitmProxy = async () => {
  const caDir = path.join(app.getPath('userData'), 'mitm-ca');
  await ensureHermesCa(caDir);
  const certPath = path.join(caDir, 'certs', 'ca.pem');
  const keyPath = path.join(caDir, 'keys', 'ca.private.key');
  const proxySettings = getProxySettings();
  const maxCaptureBodySizeMb = Math.max(1, Math.round(proxySettings.maxCaptureBodySizeMb || 5));
  const maxCaptureBodySizeBytes = maxCaptureBodySizeMb * 1024 * 1024;
  applyGlobalMockttpBodyLimit(maxCaptureBodySizeBytes);
  const proxy: any = getLocal({
    http2: 'fallback',
    https: {
      certPath,
      keyPath,
    },
    maxBodySize: maxCaptureBodySizeBytes,
  });
  const acceptsOtherDevices = listensOnAllInterfaces();
  // Left alone, mockttp listens on every interface.
  if (!acceptsOtherDevices) bindProxyTo(proxy, LOOPBACK);

  const pendingRequests = new Map<string, PendingExchange>();
  // What a rule did to a request, by request id. Kept apart from the pending exchanges because the
  // rule callback can run before mockttp announces the request.
  const ruleEffects = new Map<string, { headersOverride?: Array<{ name: string; value: string }>; closedByRule?: string }>();
  const webSocketEntries = new Map<string, ProxyEntry>();
  const nextTlsFailureEntry = createTlsFailureTracker(getEntryById);

  /** The entry for an exchange as it stands now, or with the given outcome. */
  const exchangeEntry = (
    exchange: PendingExchange,
    outcome: {
      state: EntryState;
      failure?: FailureReason | null;
      error?: string | null;
      status?: number | null;
      responseHeaders?: Record<string, string | string[]>;
      responseBody?: Buffer;
      responseHttpVersion?: string | null;
      responseStartAt?: number | null;
      responseEndAt?: number | null;
    },
  ) => {
    const head = exchange.responseHead;
    const responseStartAt = outcome.responseStartAt ?? head?.startAt ?? null;
    const responseEndAt = outcome.responseEndAt ?? null;
    return buildEntry({
      id: exchange.entryId,
      state: outcome.state,
      failure: outcome.failure ?? null,
      error: outcome.error || undefined,
      target: exchange.target,
      request: {
        method: exchange.request?.method || '',
        headers: normalizeHeaders(exchange.request?.headers),
        httpVersion: exchange.request?.httpVersion,
      },
      requestHeadersOverride: exchange.headersOverride ?? ruleEffects.get(exchange.requestId)?.headersOverride ?? null,
      status: outcome.status ?? head?.status ?? null,
      responseHeaders: outcome.responseHeaders ?? head?.headers ?? {},
      requestBody: exchange.requestBody,
      responseBody: outcome.responseBody ?? Buffer.alloc(0),
      responseHttpVersion: outcome.responseHttpVersion ?? head?.httpVersion ?? null,
      durationMs: computeDurationMs(exchange.requestStartAt, responseEndAt),
      requestStartAt: exchange.requestStartAt,
      requestEndAt: exchange.requestEndAt,
      responseStartAt,
      responseEndAt,
    });
  };

  /**
   * Takes an exchange out of the pending set and returns it with what a rule did to it.
   * Null when it is unknown, or when its entry was deleted meanwhile.
   */
  const settleExchange = (requestId: string) => {
    const exchange = pendingRequests.get(requestId);
    const effects = ruleEffects.get(requestId) || {};
    ruleEffects.delete(requestId);
    if (!exchange) return null;
    pendingRequests.delete(requestId);
    if (exchange.slowResponseTimer) clearTimeout(exchange.slowResponseTimer);
    // Shown as pending, then deleted (or cleared) by the user: do not bring it back.
    if (exchange.recorded && !hasEntry(exchange.entryId)) return null;
    exchange.headersOverride = effects.headersOverride ?? null;
    return { exchange, effects };
  };

  // http(s)://hermes.proxy/ is answered by Hermes itself (landing page for launched browsers).
  // Registered first so it wins over the pass-through rule below.
  await proxy
    .forAnyRequest()
    .forHostname(HERMES_HOSTNAME)
    // Without always(), mockttp only uses a rule once when a later rule also matches.
    .always()
    .thenCallback((req: any) => {
      let pathname = '/';
      try {
        pathname = new URL(req.url).pathname;
      } catch {
        // Keep the default.
      }
      return buildLandingResponse(pathname, { proxyPort: getProxyPort(), caCertPath: certPath });
    });

  await proxy.forAnyRequest().thenPassThrough({
    beforeRequest: async (req: any) => {
      const requestHeaders = normalizeHeaders(req.headers);
      const requestUrl = toAbsoluteRequestUrl(req, requestHeaders);
      const requestInfo = {
        method: req.method || '',
        host: (() => {
          try {
            return new URL(requestUrl || '').host || '';
          } catch (err) {
            return firstHeaderValue(requestHeaders[':authority']) || firstHeaderValue(requestHeaders.host) || '';
          }
        })(),
        url: requestUrl || req.url || '',
        headers: requestHeaders,
      };
      const activeRule = getRules().find((rule) => matchRule(rule, requestInfo));
      if (!activeRule) return undefined;
      const requestId = String(req.id ?? '');
      if (activeRule.actions.type === 'delay' && activeRule.actions.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, activeRule.actions.delayMs));
      }
      if (activeRule.actions.type === 'overrideHeaders' && activeRule.actions.overrideHeaders.length) {
        ruleEffects.set(requestId, { headersOverride: activeRule.actions.overrideHeaders });
        const nextHeaders = applyHeaderOverrides(requestHeaders, activeRule.actions.overrideHeaders);
        return { headers: nextHeaders };
      }
      const shortCircuitResponse = buildRuleShortCircuitResponse(activeRule);
      if (shortCircuitResponse) {
        if (shortCircuitResponse.response === 'close') ruleEffects.set(requestId, { closedByRule: activeRule.name || 'unnamed' });
        return shortCircuitResponse;
      }
      return undefined;
    },
  });
  await proxy.forAnyWebSocket().thenPassThrough();

  // Headers received: the request is recorded right away, as pending. Whatever happens next
  // (response, abort, nothing at all) is then visible instead of leaving no trace.
  await proxy.on('request-initiated', async (req: any) => {
    const requestId = String(req.id ?? '');
    if (!requestId) return;
    const requestHeaders = normalizeHeaders(req.headers);
    let target: URL;
    try {
      target = new URL(toAbsoluteRequestUrl(req, requestHeaders));
    } catch (err) {
      return;
    }
    if (isHermesHost(target.hostname)) return;
    const timingEvents = req.timingEvents || {};
    const requestStartAt =
      toEventEpochMs(timingEvents, 'startTimestamp') ??
      toEpochMs(timingEvents.startTime) ??
      Date.now();
    const exchange: PendingExchange = {
      requestId,
      entryId: newEntryId(),
      target,
      request: req,
      requestBody: Buffer.alloc(0),
      headersOverride: null,
      requestStartAt,
      requestEndAt: null,
      responseHead: null,
      recorded: false,
      slowResponseTimer: null,
    };
    pendingRequests.set(requestId, exchange);
    exchange.recorded = broadcastEntry(exchangeEntry(exchange, { state: 'pending' }));
  });

  // Body received.
  await proxy.on('request', async (req: any) => {
    const exchange = pendingRequests.get(String(req.id ?? ''));
    if (!exchange) return;
    exchange.request = req;
    exchange.requestBody = req.body?.buffer ?? Buffer.alloc(0);
    exchange.requestEndAt = toEventEpochMs(req.timingEvents, 'bodyReceivedTimestamp') ?? exchange.requestStartAt;
    // Only worth an update when there is a body to show.
    if (exchange.requestBody.length && hasEntry(exchange.entryId)) {
      broadcastEntry(exchangeEntry(exchange, { state: 'pending' }));
    }
  });

  // Status and headers sent to the client, body still to come. A response that takes a while
  // (a download, an event stream) shows its status meanwhile; quick ones just complete.
  await proxy.on('response-initiated', async (res: any) => {
    const exchange = pendingRequests.get(String(res.id ?? ''));
    if (!exchange) return;
    exchange.responseHead = {
      status: typeof res.statusCode === 'number' ? res.statusCode : null,
      headers: normalizeHeaders(res.headers),
      httpVersion: exchange.request?.httpVersion ?? null,
      startAt: toEventEpochMs(res.timingEvents, 'headersSentTimestamp') ?? Date.now(),
    };
    exchange.slowResponseTimer = setTimeout(() => {
      exchange.slowResponseTimer = null;
      if (pendingRequests.get(String(res.id)) === exchange && hasEntry(exchange.entryId)) {
        broadcastEntry(exchangeEntry(exchange, { state: 'pending' }));
      }
    }, SLOW_RESPONSE_MS);
  });

  // The request ended without a complete response: the client went away, a rule closed the
  // connection, or the connection broke. mockttp sends no `response` event in that case.
  await proxy.on('abort', async (req: any) => {
    const requestId = String(req.id ?? '');
    const abortedAt = toEventEpochMs(req.timingEvents, 'abortedTimestamp') ?? Date.now();
    const webSocketEntry = webSocketEntries.get(requestId);
    const settled = settleExchange(requestId);
    if (settled) {
      const { exchange, effects } = settled;
      const { failure, error } = describeAbort(req.error, {
        ruleName: effects.closedByRule,
        responseStarted: Boolean(exchange.responseHead),
      });
      broadcastEntry(exchangeEntry(exchange, { state: 'failed', failure, error, responseEndAt: abortedAt }));
      return;
    }

    if (!webSocketEntry) return;
    webSocketEntries.delete(requestId);
    if (!hasEntry(requestId)) return;
    const neverOpened = webSocketEntry.webSocketState === 'connecting';
    broadcastEntry({
      ...webSocketEntry,
      ...(neverOpened ? { state: 'failed' as const, failure: 'aborted' as const } : {}),
      webSocketState: 'closed',
      webSocketCloseCode: neverOpened ? webSocketEntry.webSocketCloseCode ?? null : 1006,
      error: neverOpened
        ? 'The connection was closed before the WebSocket upgrade completed.'
        : 'The WebSocket connection was lost without a close frame.',
      responseEndAt: abortedAt,
      durationMs: computeDurationMs(webSocketEntry.requestStartAt, abortedAt),
      timingReceiveMs: computeDurationMs(webSocketEntry.responseStartAt, abortedAt),
    });
  });

  // The client gave up on the TLS handshake (it does not trust the Hermes CA, or pins the server
  // certificate). There is no request to show, only the host: without an entry, traffic to that
  // host would be missing with nothing to say why.
  await proxy.on('tls-client-error', async (failure: any) => {
    const entry = nextTlsFailureEntry(failure || {});
    if (isHermesHost(entry.host)) return;
    broadcastEntry(entry);
  });

  await proxy.on('websocket-request', async (req: any) => {
    const requestHeaders = normalizeHeaders(req.headers);
    const target = toWebSocketTargetUrl(req, requestHeaders);
    if (!target) return;

    const timingEvents = req.timingEvents || {};
    const requestStartAt =
      toEventEpochMs(timingEvents, 'startTimestamp') ??
      toEpochMs(timingEvents.startTime) ??
      Date.now();
    const requestEndAt =
      toEventEpochMs(timingEvents, 'bodyReceivedTimestamp') ??
      requestStartAt;
    const entryId = String(req.id ?? req.requestId ?? `${Date.now()}-${Math.random()}`);
    const entry = createWebSocketEntry({
      entryId,
      target,
      request: {
        method: req.method || 'GET',
        headers: requestHeaders,
        httpVersion: req.httpVersion,
      },
      status: null,
      responseHeaders: {},
      responseHttpVersion: null,
      requestStartAt,
      requestEndAt,
      responseStartAt: null,
      responseEndAt: null,
      state: 'connecting',
      messages: [],
      closeCode: null,
      closeReason: null,
    });

    webSocketEntries.set(entryId, entry);
    broadcastEntry(entry);
  });

  await proxy.on('websocket-accepted', async (res: any) => {
    const entryId = String(res.id ?? res.requestId ?? '');
    const currentEntry = entryId ? webSocketEntries.get(entryId) : null;
    if (!currentEntry) return;

    const responseHeaders = normalizeHeaders(res.headers);
    const timingEvents = res.timingEvents || {};
    const responseStartAt =
      toEventEpochMs(timingEvents, 'wsAcceptedTimestamp') ??
      toEventEpochMs(timingEvents, 'headersSentTimestamp') ??
      currentEntry.requestEndAt ??
      currentEntry.requestStartAt ??
      Date.now();
    const nextEntry = createWebSocketEntry({
      entryId,
      target: getWebSocketTargetFromEntry(currentEntry),
      request: {
        method: currentEntry.method || 'GET',
        headers: currentEntry.requestHeaders,
        httpVersion: currentEntry.requestHttpVersion,
      },
      status: typeof res.statusCode === 'number' ? res.statusCode : 101,
      responseHeaders,
      responseHttpVersion: currentEntry.responseHttpVersion ?? null,
      requestStartAt: currentEntry.requestStartAt,
      requestEndAt: currentEntry.requestEndAt,
      responseStartAt,
      responseEndAt: currentEntry.responseEndAt ?? null,
      state: currentEntry.webSocketState === 'closed' ? 'closed' : 'open',
      messages: currentEntry.webSocketMessages ?? [],
      closeCode: currentEntry.webSocketCloseCode ?? null,
      closeReason: currentEntry.webSocketCloseReason ?? null,
    });

    webSocketEntries.set(entryId, nextEntry);
    broadcastEntry(nextEntry);
  });

  const updateWebSocketMessages = (message: any) => {
    const streamId = String(message?.streamId ?? '');
    const currentEntry = streamId ? webSocketEntries.get(streamId) : null;
    if (!currentEntry) return;

    const frame = buildWebSocketFrame(message);
    const nextMessages = [...(currentEntry.webSocketMessages ?? []), frame];
    const nextEntry: ProxyEntry = {
      ...currentEntry,
      webSocketMessages: nextMessages,
      webSocketMessageCount: nextMessages.length,
      responseEndAt: frame.timestamp ?? currentEntry.responseEndAt ?? null,
      durationMs: computeDurationMs(currentEntry.requestStartAt, frame.timestamp ?? currentEntry.responseEndAt),
      timingReceiveMs: computeDurationMs(currentEntry.responseStartAt, frame.timestamp ?? currentEntry.responseEndAt),
    };

    webSocketEntries.set(streamId, nextEntry);
    broadcastEntry(nextEntry);
  };

  await proxy.on('websocket-message-received', async (message: any) => {
    updateWebSocketMessages(message);
  });

  await proxy.on('websocket-message-sent', async (message: any) => {
    updateWebSocketMessages(message);
  });

  await proxy.on('websocket-close', async (close: any) => {
    const streamId = String(close?.streamId ?? '');
    const currentEntry = streamId ? webSocketEntries.get(streamId) : null;
    if (!currentEntry) return;

    const closedAt =
      toEventEpochMs(close?.timingEvents, 'wsClosedTimestamp') ??
      currentEntry.responseEndAt ??
      Date.now();
    const nextEntry: ProxyEntry = {
      ...currentEntry,
      webSocketState: 'closed',
      webSocketCloseCode:
        typeof close?.closeCode === 'number' ? close.closeCode : currentEntry.webSocketCloseCode ?? null,
      webSocketCloseReason:
        typeof close?.closeReason === 'string' ? close.closeReason : currentEntry.webSocketCloseReason ?? null,
      responseEndAt: closedAt,
      durationMs: computeDurationMs(currentEntry.requestStartAt, closedAt),
      timingReceiveMs: computeDurationMs(currentEntry.responseStartAt, closedAt),
    };

    webSocketEntries.delete(streamId);
    broadcastEntry(nextEntry);
  });

  await proxy.on('response', async (res: any) => {
    const requestId = String(res.id ?? res.requestId ?? '');
    const responseHeaders = normalizeHeaders(res.headers);
    const timingEvents = res.timingEvents || {};

    // A WebSocket request answered with a plain HTTP response: the server refused the upgrade.
    const webSocketEntry = webSocketEntries.get(requestId);
    if (webSocketEntry) {
      webSocketEntries.delete(requestId);
      if (!hasEntry(requestId)) return;
      const refusedAt = toEventEpochMs(timingEvents, 'responseSentTimestamp') ?? Date.now();
      broadcastEntry({
        ...webSocketEntry,
        status: typeof res.statusCode === 'number' ? res.statusCode : null,
        responseHeaders,
        webSocketState: 'closed',
        error: `The server refused the WebSocket upgrade${typeof res.statusCode === 'number' ? ` (HTTP ${res.statusCode})` : ''}.`,
        responseStartAt: refusedAt,
        responseEndAt: refusedAt,
        durationMs: computeDurationMs(webSocketEntry.requestStartAt, refusedAt),
      });
      return;
    }

    const settled = settleExchange(requestId);
    if (!settled) return;
    const { exchange } = settled;
    exchange.requestEndAt =
      exchange.requestEndAt ?? toEventEpochMs(timingEvents, 'bodyReceivedTimestamp') ?? exchange.requestStartAt;
    const responseStartAt =
      toEventEpochMs(timingEvents, 'headersSentTimestamp') ??
      toEventEpochMs(timingEvents, 'bodyReceivedTimestamp') ??
      exchange.requestEndAt;
    const responseEndAt =
      toEventEpochMs(timingEvents, 'responseSentTimestamp') ??
      toEventEpochMs(timingEvents, 'bodyReceivedTimestamp') ??
      responseStartAt;
    const status = typeof res.statusCode === 'number' ? res.statusCode : null;
    // A response Hermes made up because it could not reach the server must not read as the server's.
    const upstreamFailure = describeUpstreamFailure(res.tags, status);

    try {
      broadcastEntry(
        exchangeEntry(exchange, {
          state: upstreamFailure ? 'failed' : 'complete',
          failure: upstreamFailure?.failure,
          error: upstreamFailure?.error,
          status,
          responseHeaders,
          responseBody: res.body?.buffer ?? Buffer.alloc(0),
          responseHttpVersion: res.httpVersion,
          responseStartAt,
          responseEndAt,
        }),
      );
    } catch (err) {
      console.error('Failed to record proxy response', err);
    }
  });

  const listenOnPort = (port: number) =>
    new Promise<void>((resolve, reject) => {
      const done = async () => {
        try {
          await proxy.start(port);
          resolve();
        } catch (err: any) {
          reject(err);
        }
      };
      void done();
    });

  let port = PROXY_PORT_START;
  while (true) {
    // A second Hermes Proxy (or anything else) may already serve this port on another address, in
    // which case starting here would not fail: it would take that program's traffic.
    if (await isPortInUse(port)) {
      port += 1;
      continue;
    }
    try {
      await listenOnPort(port);
      break;
    } catch (err: any) {
      if (err?.code === 'EADDRINUSE') {
        port += 1;
        continue;
      }
      throw err;
    }
  }

  // What was asked for is not taken on trust: the proxy must not be open to the network by accident.
  const boundAddress = getBoundAddress(proxy);
  if (!acceptsOtherDevices && boundAddress !== LOOPBACK) {
    await Promise.resolve(proxy.stop()).catch(() => {});
    throw new Error(`The proxy could not be limited to this computer (it listened on ${boundAddress ?? 'an unknown address'}), so it was stopped.`);
  }

  setProxyPort(port);
  const displayHost = acceptsOtherDevices ? getLocalNetworkIp() || LOOPBACK : LOOPBACK;
  setProxyHost(displayHost);
  setProxyInstance(proxy);
  setCaCertPath(certPath);
  console.log(`Hermes Proxy MITM listening on ${boundAddress}, port ${port}${acceptsOtherDevices ? ' (every interface)' : ' (this computer only)'}`);
  console.log(`Hermes Proxy endpoint for clients: http://${displayHost}:${port}`);
  console.log(`Root CA generated at: ${certPath}`);
  broadcastCaReady();
  broadcastPortReady();
  broadcastEndpointReady();
};

export const stopMitmProxy = async () => {
  const proxyInstance = getProxyInstance();
  const stop = proxyInstance?.stop;
  if (typeof stop !== 'function') {
    setProxyInstance(null);
    return;
  }
  // Called on the instance: on its own, stop() throws and the old proxy keeps its port.
  const stopProxy = () => stop.call(proxyInstance);

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    try {
      Promise.resolve(stopProxy())
        .then(() => done())
        .catch((err) => {
          console.error('Failed to stop proxy', err);
          done();
        });
    } catch (err) {
      console.error('Failed to stop MITM proxy', err);
      done();
    }
  });

  setProxyInstance(null);
};

export const restartMitmProxy = async () => {
  await stopMitmProxy();
  await startMitmProxy();
};
