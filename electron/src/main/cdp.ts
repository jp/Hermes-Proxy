/**
 * A minimal Chrome DevTools Protocol client over the browser's debugging pipe
 * (`--remote-debugging-pipe`): JSON messages, each ended by a NUL byte.
 *
 * A pipe, not a debugging port: a port on localhost would let any program on this computer drive the
 * browser, and read the pages and cookies of whoever is logged in there.
 *
 * No Electron imports, so it can be unit tested with plain streams.
 */
import type { Readable, Writable } from 'stream';

export class CdpError extends Error {}

type Listener = (params: any, sessionId: string | undefined) => void;

interface Pending {
  resolve: (result: any) => void;
  reject: (err: Error) => void;
  method: string;
}

/** One message may be large (a screenshot, a page's HTML), but a browser gone wrong must not fill the memory. */
const MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

export class CdpConnection {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, Set<Listener>>();
  private chunks: Buffer[] = [];
  private buffered = 0;
  private closed = false;

  constructor(
    private readonly input: Writable,
    output: Readable,
  ) {
    output.on('data', (chunk: Buffer) => this.read(chunk));
    output.on('end', () => this.close('The browser closed its debugging pipe.'));
    output.on('error', (err) => this.close(`The browser's debugging pipe failed: ${err.message}`));
    input.on('error', (err) => this.close(`The browser's debugging pipe failed: ${err.message}`));
  }

  get isClosed() {
    return this.closed;
  }

  private read(chunk: Buffer) {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(0, start);
      if (end === -1) break;
      this.chunks.push(chunk.subarray(start, end));
      const message = Buffer.concat(this.chunks).toString('utf8');
      this.chunks = [];
      this.buffered = 0;
      start = end + 1;
      this.dispatch(message);
    }
    if (start < chunk.length) {
      this.chunks.push(chunk.subarray(start));
      this.buffered += chunk.length - start;
      if (this.buffered > MAX_MESSAGE_BYTES) this.close('The browser sent a message that is too large.');
    }
  }

  private dispatch(text: string) {
    let message: any;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new CdpError(`${pending.method}: ${message.error.message || 'failed'}`));
      else pending.resolve(message.result ?? {});
      return;
    }
    if (typeof message.method !== 'string') return;
    for (const listener of this.listeners.get(message.method) || []) {
      try {
        listener(message.params ?? {}, message.sessionId);
      } catch (err) {
        console.error(`CDP listener for ${message.method} failed`, err);
      }
    }
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closed) return Promise.reject(new CdpError('The browser is closed.'));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.input.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  on(method: string, listener: Listener) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  /** Ends every call still waiting for an answer. Safe to call more than once. */
  close(reason = 'The browser is closed.') {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new CdpError(reason));
    this.pending.clear();
    for (const listener of this.listeners.get('close') || []) listener({ reason }, undefined);
    this.listeners.clear();
  }
}
