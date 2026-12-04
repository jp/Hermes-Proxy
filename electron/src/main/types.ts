export type HeaderValue = string | string[] | number | boolean | null | undefined;

export type HeaderMap = Record<string, HeaderValue>;

export interface WebSocketFrame {
  id: string;
  direction: 'sent' | 'received';
  content: string;
  encoding: 'utf8' | 'base64';
  isBinary: boolean;
  size: number;
  timestamp: number | null;
}

export interface RuleHeaderMatcher {
  name: string;
  value: string;
}

export interface RuleHeaderOverride {
  name: string;
  value: string;
}

export interface RuleResponseOverride {
  statusCode: number;
  headers: RuleHeaderOverride[];
  body: string;
}

export type RuleActionType = 'none' | 'delay' | 'overrideHeaders' | 'overrideResponse' | 'close';

export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  match: {
    methods: string[];
    hosts: string[];
    urls: string[];
    headers: RuleHeaderMatcher[];
  };
  actions: {
    type: RuleActionType;
    delayMs: number;
    overrideHeaders: RuleHeaderOverride[];
    overrideResponse: RuleResponseOverride;
  };
}

/**
 * Where an exchange stands. Entries are recorded as soon as the request starts, so that requests
 * which never get a response stay visible. Absent on WebSockets and imported entries (complete).
 */
export type EntryState = 'pending' | 'complete' | 'failed';

/** Why an exchange has no response from the server. */
export type FailureReason =
  /** The client went away before a response was sent. */
  | 'aborted'
  /** A Hermes rule closed the connection. */
  | 'closed-by-rule'
  /** Hermes could not reach the server, or lost it, and answered 502 itself. */
  | 'upstream'
  /** The client refused the Hermes certificate: untrusted CA, or certificate pinning. */
  | 'tls-cert-rejected'
  /** The client hung up during the TLS handshake, or right after it without sending anything. */
  | 'tls-dropped'
  /** Any other TLS handshake failure. */
  | 'tls-error';

export interface ProxyEntry {
  id: string;
  /** 'tls' is a TLS handshake that failed: no request was ever seen, only the host is known. */
  kind?: 'http' | 'websocket' | 'tls';
  state?: EntryState;
  failure?: FailureReason | null;
  /** For kind 'tls': how many handshakes in a row failed this way for this host (they share one entry). */
  tlsAttempts?: number;
  timestamp?: string;
  url?: string;
  referrer?: string | null;
  parentId?: string | null;
  method: string;
  status?: number | null;
  protocol?: string;
  host: string;
  path: string;
  query?: string;
  requestHeaders: HeaderMap;
  responseHeaders: HeaderMap;
  requestBody?: string;
  responseBody?: string;
  requestDecodedBody?: string | null;
  responseDecodedBody?: string | null;
  requestBodyBinaryPreview?: string | null;
  responseBodyBinaryPreview?: string | null;
  requestBodySize?: number;
  responseBodySize?: number;
  requestDecodedSize?: number | null;
  responseDecodedSize?: number | null;
  requestHttpVersion?: string;
  responseHttpVersion?: string;
  durationMs?: number | null;
  error?: string | null;
  requestEncoding?: string | null;
  responseEncoding?: string | null;
  requestStartAt?: number | null;
  requestEndAt?: number | null;
  responseStartAt?: number | null;
  responseEndAt?: number | null;
  timingSendMs?: number | null;
  timingWaitMs?: number | null;
  timingReceiveMs?: number | null;
  webSocketState?: 'connecting' | 'open' | 'closed';
  webSocketStreamId?: string;
  webSocketMessages?: WebSocketFrame[];
  webSocketMessageCount?: number;
  webSocketCloseCode?: number | null;
  webSocketCloseReason?: string | null;
}

export interface RuleRequestInfo {
  method: string;
  host: string;
  url: string;
  headers: HeaderMap;
}

export interface RepeatRequestOverrides {
  url?: string;
  headers?: Array<{ name: string; value: string }>;
  method?: string;
  body?: string;
  /** Give up when no answer has come after this long. */
  timeoutMs?: number;
}

export interface ProxySettings {
  listenOnAllInterfaces: boolean;
  maxCaptureBodySizeMb: number;
}

/**
 * Set for one run by how the app was started ("hermes start" listens on this computer only unless
 * told otherwise). It wins over the saved setting and is never saved.
 */
export type ListenOverride = 'local' | 'lan' | null;

export interface CertificateAttribute {
  name: string;
  shortName: string;
  oid: string;
  value: string;
}

export interface CertificateExtensionDetail {
  key: string;
  value: string;
}

export interface CertificateExtensionSummary {
  name: string;
  oid: string;
  critical: boolean;
  details: CertificateExtensionDetail[];
}

export interface CaCertificateDetails {
  subject: CertificateAttribute[];
  issuer: CertificateAttribute[];
  serialNumberHex: string;
  serialNumberDecimal: string;
  version: number | null;
  validFrom: string;
  validTo: string;
  signatureAlgorithm: string;
  fingerprintSha256: string;
  fingerprintSha1: string;
  publicKeyAlgorithm: string;
  publicKeyBits: number | null;
  publicKeyFingerprintSha256: string;
  subjectKeyIdentifier: string;
  authorityKeyIdentifier: string;
  extensions: CertificateExtensionSummary[];
}
