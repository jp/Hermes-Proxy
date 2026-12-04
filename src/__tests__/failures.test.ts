// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  TLS_FAILURE_FOLD_MS,
  buildTlsFailureEntry,
  createTlsFailureTracker,
  describeAbort,
  describeTlsFailure,
  describeUpstreamFailure,
  tlsFailureHost,
} from '../../electron/src/main/failures';
import { buildEntry, buildEntryFromHar, buildHarEntry } from '../../electron/src/main/entries';
import type { ProxyEntry } from '../../electron/src/main/types';
import { FAILURE_LABELS, isHttpExchange, statusLabel } from '../utils/capture';

describe('aborted requests', () => {
  it('blames the client when nothing else is known', () => {
    expect(describeAbort(undefined)).toEqual({
      failure: 'aborted',
      error: 'The client closed the connection before a response was sent.',
    });
    expect(describeAbort(undefined, { responseStarted: true }).error).toBe(
      'The client closed the connection before the response was complete.',
    );
  });

  it('reports the underlying error when there is one', () => {
    expect(describeAbort({ code: 'ECONNRESET', message: 'socket hang up' })).toEqual({
      failure: 'aborted',
      error: 'The connection failed before a response was sent: socket hang up.',
    });
  });

  it('names the rule that closed the connection', () => {
    expect(describeAbort({ code: 'E_RULE_BREQ_CLOSE' }, { ruleName: 'kill checkout' })).toEqual({
      failure: 'closed-by-rule',
      error: 'Connection closed by the rule "kill checkout".',
    });
    expect(describeAbort({ code: 'E_RULE_BREQ_CLOSE', message: 'Connection closed intentionally by rule' }).failure).toBe(
      'closed-by-rule',
    );
  });
});

describe('responses Hermes made up', () => {
  it('leaves real responses alone', () => {
    expect(describeUpstreamFailure([], 502)).toBeNull();
    expect(describeUpstreamFailure(undefined, 200)).toBeNull();
    expect(describeUpstreamFailure(['socket-metadata:x'], 502)).toBeNull();
  });

  it('explains common upstream errors and keeps the code', () => {
    expect(describeUpstreamFailure(['passthrough-error:ENOTFOUND'], 502)).toEqual({
      failure: 'upstream',
      error: 'Hermes could not get a response from the server and answered 502 itself: the host name does not resolve (ENOTFOUND).',
    });
    expect(describeUpstreamFailure(['passthrough-error:ECONNREFUSED'], 502)?.error).toContain('refused the connection');
  });

  it('falls back to the raw code, or to a generic reason', () => {
    expect(describeUpstreamFailure(['passthrough-error:EWEIRD'], 502)?.error).toContain('itself: EWEIRD.');
    expect(describeUpstreamFailure(['passthrough-error:undefined'], 500)?.error).toBe(
      'Hermes could not get a response from the server and answered 500 itself: the request could not be forwarded.',
    );
    expect(describeUpstreamFailure(['passthrough-tls-error:ssl-alert-40', 'passthrough-error:undefined'], 502)?.error).toContain(
      'ssl-alert-40',
    );
  });
});

describe('TLS handshakes the client gave up on', () => {
  const event = (overrides = {}) => ({
    failureCause: 'cert-rejected',
    destination: { hostname: 'api.example.com', port: 443 },
    tlsMetadata: { sniHostname: 'api.example.com' },
    timingEvents: { startTime: 1_800_000_000_000, connectTimestamp: 1000, failureTimestamp: 1012.4 },
    ...overrides,
  });

  it('finds the host from SNI, then from the tunnel target', () => {
    expect(tlsFailureHost(event())).toBe('api.example.com');
    expect(tlsFailureHost(event({ tlsMetadata: {}, destination: { hostname: 'api.example.com', port: 8443 } }))).toBe(
      'api.example.com:8443',
    );
    expect(tlsFailureHost(event({ tlsMetadata: {}, destination: { hostname: '::1', port: 443 } }))).toBe('[::1]');
    expect(tlsFailureHost({})).toBe('');
  });

  it('tells a refused certificate from other handshake failures', () => {
    expect(describeTlsFailure('cert-rejected', 'h').failure).toBe('tls-cert-rejected');
    expect(describeTlsFailure('closed', 'h').failure).toBe('tls-dropped');
    expect(describeTlsFailure('reset', 'h').failure).toBe('tls-dropped');
    expect(describeTlsFailure('no-shared-cipher', 'h').failure).toBe('tls-error');
    expect(describeTlsFailure('handshake-timeout', 'h').failure).toBe('tls-error');
    expect(describeTlsFailure(undefined, 'h').failure).toBe('tls-error');
    expect(describeTlsFailure('cert-rejected', 'api.example.com').error).toContain('api.example.com');
  });

  it('builds an entry with a host and no request', () => {
    const entry = buildTlsFailureEntry(event());
    expect(entry).toMatchObject({
      kind: 'tls',
      state: 'failed',
      failure: 'tls-cert-rejected',
      tlsAttempts: 1,
      method: 'CONNECT',
      status: null,
      protocol: 'https:',
      host: 'api.example.com',
      path: '',
      requestStartAt: 1_800_000_000_000,
      responseEndAt: 1_800_000_000_012,
      durationMs: 12,
    });
    // Not registered under a URL, so later requests are never linked to it as their parent.
    expect(entry.url).toBeUndefined();
    expect(isHttpExchange(entry)).toBe(false);
    expect(statusLabel(entry)).toBe('TLS');
    expect(buildTlsFailureEntry({}, 5).host).toBe('unknown');
  });

  it('folds repeated failures for a host into one entry while they keep coming', () => {
    const recorded = new Map<string, ProxyEntry>();
    const next = createTlsFailureTracker((id) => recorded.get(id));
    const record = (entry: ProxyEntry) => recorded.set(entry.id, entry);

    const first = next(event(), 1000);
    record(first);
    const second = next(event(), 2000);
    record(second);
    expect(second.id).toBe(first.id);
    expect(second.tlsAttempts).toBe(2);

    // Another host, or another reason, is another entry.
    const otherHost = next(event({ tlsMetadata: { sniHostname: 'cdn.example.com' } }), 2100);
    expect(otherHost.id).not.toBe(first.id);
    expect(next(event({ failureCause: 'no-shared-cipher' }), 2200).id).not.toBe(first.id);

    // A quiet period starts a new entry...
    const later = next(event(), 2000 + TLS_FAILURE_FOLD_MS + 1);
    expect(later.id).not.toBe(first.id);
    expect(later.tlsAttempts).toBe(1);

    // ...and so does a deleted one.
    record(later);
    recorded.delete(later.id);
    expect(next(event(), 2000 + TLS_FAILURE_FOLD_MS + 50).tlsAttempts).toBe(1);
  });
});

describe('entry states', () => {
  const target = new URL('https://api.example.com/v1/items');

  it('keeps the id of a pending entry when it completes', () => {
    const pending = buildEntry({ id: 'fixed-id', state: 'pending', target, request: { method: 'GET' } });
    const complete = buildEntry({ id: 'fixed-id', state: 'complete', target, request: { method: 'GET' }, status: 200 });
    expect(pending).toMatchObject({ id: 'fixed-id', state: 'pending', status: null });
    expect(complete).toMatchObject({ id: 'fixed-id', state: 'complete', status: 200 });
    expect(statusLabel(pending)).toBe('…');
    expect(buildEntry({ target, request: {} }).state).toBeUndefined();
  });

  it('labels every failure reason', () => {
    for (const label of Object.values(FAILURE_LABELS)) expect(label).toBeTruthy();
    const failed = buildEntry({ state: 'failed', failure: 'aborted', error: 'gone', target, request: {} });
    expect(failed).toMatchObject({ state: 'failed', failure: 'aborted', error: 'gone' });
    expect(statusLabel(failed)).toBe('ERR');
  });

  it('carries the reason through a HAR export and import', () => {
    const failed = buildEntry({ state: 'failed', failure: 'aborted', error: 'The client closed the connection.', target, request: { method: 'GET' } });
    const har = buildHarEntry(failed);
    expect(har.response).toMatchObject({ status: 0, _error: 'The client closed the connection.' });
    expect(buildEntryFromHar(har).error).toBe('The client closed the connection.');
    expect(buildHarEntry(buildEntry({ target, request: {}, status: 200 })).response).not.toHaveProperty('_error');
  });
});
