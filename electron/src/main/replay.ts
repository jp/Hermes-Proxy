import http from 'http';
import https from 'https';
import type { OutgoingHttpHeaders, RequestOptions } from 'http';
import { buildEntry } from './entries';
import type { ProxyEntry, RepeatRequestOverrides } from './types';
import { broadcastEntry } from './broadcast';
import { buildReplayHeaders, sanitizeHeaders } from './headers';
import { buildEntryUrl } from './entries';
import { isTimeoutError } from './utils';

const resolveReplayUrl = (entry: ProxyEntry, overrideUrl?: string) => {
  const candidate = overrideUrl?.trim();
  if (!candidate) {
    return new URL(buildEntryUrl(entry));
  }
  try {
    return new URL(candidate);
  } catch (err) {
    if (!candidate.includes('://')) {
      const protocol = entry.protocol || 'http:';
      return new URL(`${protocol}//${candidate}`);
    }
    throw err;
  }
};

export const repeatEntryRequest = (entry: ProxyEntry, overrides: RepeatRequestOverrides = {}) =>
  new Promise<ProxyEntry>((resolve, reject) => {
    const url = resolveReplayUrl(entry, overrides.url);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const method = overrides.method || entry.method || 'GET';
    const hasBodyOverride = typeof overrides.body === 'string';
    const hasDecodedBody = hasBodyOverride ? true : Boolean(entry.requestDecodedBody);
    const requestBodyText = hasBodyOverride
      ? overrides.body
      : hasDecodedBody
        ? entry.requestDecodedBody
        : entry.requestBody;
    const requestBodyBuffer = requestBodyText ? Buffer.from(requestBodyText) : Buffer.alloc(0);
    const replayHeaders = buildReplayHeaders(entry.requestHeaders || {}, overrides.headers);
    const headers = sanitizeHeaders(replayHeaders, { stripContentEncoding: hasDecodedBody }) as OutgoingHttpHeaders;
    if (typeof requestBodyText === 'string') {
      headers['content-length'] = String(requestBodyBuffer.length);
    }
    const options: RequestOptions = {
      method,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      headers,
    };
    const startedAt = Date.now();
    let requestEndAt: number | null = null;
    let responseStartAt: number | null = null;
    const req = transport.request(options, (res) => {
      const responseChunks: Buffer[] = [];
      res.on('data', (chunk) => {
        if (!responseStartAt) responseStartAt = Date.now();
        responseChunks.push(chunk);
      });
      res.on('end', () => {
        const responseEndAt = Date.now();
        const responseBody = Buffer.concat(responseChunks);
        const replayed = buildEntry({
          target: url,
          request: {
            method,
            headers: replayHeaders,
            httpVersion: entry.requestHttpVersion?.replace('HTTP/', '') || '1.1',
          },
          state: 'complete',
          status: res.statusCode,
          responseHeaders: res.headers,
          requestBody: requestBodyBuffer,
          responseBody,
          responseHttpVersion: res.httpVersion,
          durationMs: Date.now() - startedAt,
          requestStartAt: startedAt,
          requestEndAt: requestEndAt ?? startedAt,
          responseStartAt: responseStartAt ?? responseEndAt,
          responseEndAt,
        });
        broadcastEntry(replayed, { force: true });
        resolve(replayed);
      });
    });
    if (overrides.timeoutMs) {
      req.setTimeout(overrides.timeoutMs, () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    }
    req.on('finish', () => {
      requestEndAt = Date.now();
    });
    req.on('error', (err) => {
      const responseEndAt = Date.now();
      broadcastEntry(
        buildEntry({
          target: url,
          request: {
            method,
            headers: replayHeaders,
            httpVersion: entry.requestHttpVersion?.replace('HTTP/', '') || '1.1',
          },
          state: 'failed',
          failure: 'upstream',
          status: null,
          responseHeaders: {},
          requestBody: requestBodyBuffer,
          responseBody: Buffer.alloc(0),
          responseHttpVersion: null,
          durationMs: Date.now() - startedAt,
          error: `The replayed request got no response: ${isTimeoutError(err) ? 'it timed out' : (err as Error)?.message || err}.`,
          requestStartAt: startedAt,
          requestEndAt: requestEndAt ?? startedAt,
          responseStartAt: responseStartAt ?? responseEndAt,
          responseEndAt,
        }),
        { force: true },
      );
      reject(err);
    });
    if (requestBodyBuffer.length) {
      req.write(requestBodyBuffer);
    }
    req.end();
  });
