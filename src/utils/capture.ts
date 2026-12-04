import type { FailureReason } from '../types';

/**
 * How far an exchange got. Shared by the app and the main process, whose entry types differ
 * slightly, hence the structural parameter types.
 */
interface EntryOutcome {
  kind?: string;
  state?: string;
  failure?: string | null;
  status?: number | null;
  error?: string | null;
}

/** A TLS handshake the client gave up on: Hermes never saw a request, only the host. */
export const isTlsFailure = (entry: EntryOutcome) => entry.kind === 'tls';

/** A request with no final outcome yet. */
export const isPending = (entry: EntryOutcome) => entry.state === 'pending';

/** An exchange (or handshake) that ended without a response from the server. */
export const isFailed = (entry: EntryOutcome) => entry.state === 'failed';

/** Something with a request in it, which can be replayed, exported or turned into a curl command. */
export const isHttpExchange = (entry: EntryOutcome) => entry.kind !== 'websocket' && entry.kind !== 'tls';

/** The failures that mean "this client does not accept the Hermes certificate". */
export const isCertificateRefusal = (failure: string | null | undefined) =>
  failure === 'tls-cert-rejected' || failure === 'tls-dropped';

/** Short labels for lists; the entry's `error` has the full sentence. */
export const FAILURE_LABELS: Record<FailureReason, string> = {
  aborted: 'aborted by the client',
  'closed-by-rule': 'closed by a rule',
  upstream: 'server unreachable',
  'tls-cert-rejected': 'certificate rejected by the client',
  'tls-dropped': 'TLS handshake dropped by the client',
  'tls-error': 'TLS handshake failed',
};

export const failureLabel = (failure: string | null | undefined) =>
  (failure && FAILURE_LABELS[failure as FailureReason]) || '';

/** What the status column shows: the status when there is one, otherwise how the exchange ended. */
export const statusLabel = (entry: EntryOutcome) => {
  if (isTlsFailure(entry)) return 'TLS';
  if (typeof entry.status === 'number') return String(entry.status);
  if (isPending(entry)) return '…';
  if (isFailed(entry) || entry.error) return 'ERR';
  return '—';
};
