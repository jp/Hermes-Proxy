/**
 * Everything that is not a completed response from the server, described so that a reader (a person
 * or a script) can tell what happened: requests the client gave up on, connections closed by a rule,
 * servers Hermes could not reach, and TLS handshakes refused by the client.
 * No Electron imports, so it can be unit tested.
 */
import { newEntryId } from './entries';
import type { FailureReason, ProxyEntry } from './types';

export interface FailureDescription {
  failure: FailureReason;
  error: string;
}

interface ErrorLike {
  code?: string;
  message?: string;
}

/** Why a request ended without Hermes sending a complete response. */
export const describeAbort = (
  error: ErrorLike | null | undefined,
  options: { ruleName?: string | null; responseStarted?: boolean } = {},
): FailureDescription => {
  if (options.ruleName || /^E_RULE_/.test(error?.code || '')) {
    return {
      failure: 'closed-by-rule',
      error: options.ruleName ? `Connection closed by the rule "${options.ruleName}".` : 'Connection closed by a Hermes rule.',
    };
  }
  const stage = options.responseStarted ? 'the response was complete' : 'a response was sent';
  const detail = error?.message || error?.code;
  return {
    failure: 'aborted',
    error: detail
      ? `The connection failed before ${stage}: ${detail}.`
      : `The client closed the connection before ${stage}.`,
  };
};

const UPSTREAM_ERRORS: Record<string, string> = {
  ENOTFOUND: 'the host name does not resolve',
  EAI_AGAIN: 'the DNS lookup failed',
  ECONNREFUSED: 'the server refused the connection',
  ECONNRESET: 'the server reset the connection',
  ETIMEDOUT: 'the connection to the server timed out',
  EHOSTUNREACH: 'the server is unreachable',
  ENETUNREACH: 'the network is unreachable',
  EPIPE: 'the server closed the connection',
  CERT_HAS_EXPIRED: "the server's certificate has expired",
  DEPTH_ZERO_SELF_SIGNED_CERT: "the server's certificate is self-signed",
  SELF_SIGNED_CERT_IN_CHAIN: "the server's certificate chain has a self-signed certificate",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "the server's certificate could not be verified",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "the issuer of the server's certificate is not trusted",
  ERR_TLS_CERT_ALTNAME_INVALID: "the server's certificate is for another host",
};

const UPSTREAM_TAG = /^passthrough-(?:tls-)?error:(.*)$/;

/**
 * mockttp tags a response it made up itself because forwarding failed (DNS, refused connection,
 * invalid server certificate...). Without this, that 502 reads as if the server had sent it.
 */
export const describeUpstreamFailure = (tags: string[] | null | undefined, status?: number | null): FailureDescription | null => {
  const codes = (tags || [])
    .map((tag) => UPSTREAM_TAG.exec(tag)?.[1])
    .filter((code): code is string => typeof code === 'string');
  if (!codes.length) return null;
  const code = codes.find((candidate) => candidate && candidate !== 'undefined' && candidate !== 'mockttp-abort') || '';
  const reason = UPSTREAM_ERRORS[code];
  const what = reason ? `${reason}${code ? ` (${code})` : ''}` : code || 'the request could not be forwarded';
  return {
    failure: 'upstream',
    error: `Hermes could not get a response from the server and answered ${status ?? 502} itself: ${what}.`,
  };
};

/** The parts of mockttp's `tls-client-error` event that are used here. */
export interface TlsFailureEvent {
  failureCause?: string;
  destination?: { hostname?: string; port?: number };
  tlsMetadata?: { sniHostname?: string };
  timingEvents?: { startTime?: number; connectTimestamp?: number; failureTimestamp?: number };
}

const NOT_CAPTURED = 'Nothing it sent to this host was captured.';

export const describeTlsFailure = (cause: string | undefined, host: string): FailureDescription => {
  switch (cause) {
    case 'cert-rejected':
      return {
        failure: 'tls-cert-rejected',
        error: `The client rejected the Hermes certificate for ${host}: it does not trust the Hermes CA, or it pins the server certificate. ${NOT_CAPTURED}`,
      };
    case 'closed':
    case 'reset':
      return {
        failure: 'tls-dropped',
        error: `The client dropped the TLS connection to ${host} without sending a request. Clients usually do this when they do not trust the Hermes CA or pin the server certificate. ${NOT_CAPTURED}`,
      };
    case 'no-shared-cipher':
      return {
        failure: 'tls-error',
        error: `The TLS handshake for ${host} failed: the client and Hermes have no TLS version or cipher in common. ${NOT_CAPTURED}`,
      };
    case 'handshake-timeout':
      return {
        failure: 'tls-error',
        error: `The client opened a connection to ${host} but never completed the TLS handshake. ${NOT_CAPTURED}`,
      };
    default:
      return { failure: 'tls-error', error: `The TLS handshake with the client failed for ${host}. ${NOT_CAPTURED}` };
  }
};

/** Host the client was trying to reach: its SNI name, else the CONNECT target. Empty when neither is known. */
export const tlsFailureHost = (event: TlsFailureEvent) => {
  const name = event.tlsMetadata?.sniHostname || event.destination?.hostname || '';
  if (!name) return '';
  const hostname = name.includes(':') && !name.startsWith('[') ? `[${name}]` : name;
  const port = event.destination?.port;
  return port && port !== 443 ? `${hostname}:${port}` : hostname;
};

export const buildTlsFailureEntry = (event: TlsFailureEvent, now = Date.now()): ProxyEntry => {
  const host = tlsFailureHost(event) || 'unknown';
  const { failure, error } = describeTlsFailure(event.failureCause, host);
  const timing = event.timingEvents || {};
  const startedAt = typeof timing.startTime === 'number' ? Math.round(timing.startTime) : now;
  const failedAt =
    typeof timing.failureTimestamp === 'number' && typeof timing.connectTimestamp === 'number'
      ? Math.round(startedAt + Math.max(0, timing.failureTimestamp - timing.connectTimestamp))
      : Math.max(now, startedAt);
  return {
    id: newEntryId(),
    kind: 'tls',
    state: 'failed',
    failure,
    error,
    tlsAttempts: 1,
    timestamp: new Date(startedAt).toISOString(),
    // No request was ever seen: this stands for the tunnel the client asked for.
    method: 'CONNECT',
    status: null,
    protocol: 'https:',
    host,
    path: '',
    query: '',
    requestHeaders: {},
    responseHeaders: {},
    requestBody: '',
    responseBody: '',
    requestBodySize: 0,
    responseBodySize: 0,
    durationMs: failedAt - startedAt,
    requestStartAt: startedAt,
    requestEndAt: null,
    responseStartAt: null,
    responseEndAt: failedAt,
  };
};

/** A client that refuses the certificate usually retries: failures this close together share one entry. */
export const TLS_FAILURE_FOLD_MS = 30_000;

/**
 * Returns the entry to record for each failed handshake: a new one, or the previous entry for the
 * same host and reason with one more attempt, as long as that entry still exists.
 */
export const createTlsFailureTracker = (findEntry: (id: string) => ProxyEntry | undefined) => {
  const rows = new Map<string, { id: string; lastAt: number }>();
  return (event: TlsFailureEvent, now = Date.now()): ProxyEntry => {
    const fresh = buildTlsFailureEntry(event, now);
    const key = `${fresh.host}|${fresh.failure}`;
    const row = rows.get(key);
    const previous = row && now - row.lastAt < TLS_FAILURE_FOLD_MS ? findEntry(row.id) : undefined;
    if (!previous) {
      rows.set(key, { id: fresh.id, lastAt: now });
      return fresh;
    }
    rows.set(key, { id: previous.id, lastAt: now });
    return {
      ...previous,
      tlsAttempts: (previous.tlsAttempts ?? 1) + 1,
      durationMs: fresh.durationMs,
      responseEndAt: fresh.responseEndAt,
    };
  };
};
