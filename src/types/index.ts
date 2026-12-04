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

/** Where an exchange stands. Absent on WebSockets and imported entries, which count as complete. */
export type EntryState = 'pending' | 'complete' | 'failed';

/** Why an exchange has no response from the server (see electron/src/main/types.ts). */
export type FailureReason =
  | 'aborted'
  | 'closed-by-rule'
  | 'upstream'
  | 'tls-cert-rejected'
  | 'tls-dropped'
  | 'tls-error';

export interface ProxyEntry {
  id: string;
  /** 'tls' is a TLS handshake that failed: no request was ever seen, only the host is known. */
  kind?: 'http' | 'websocket' | 'tls';
  state?: EntryState;
  failure?: FailureReason | null;
  /** For kind 'tls': how many handshakes in a row failed this way for this host (they share one entry). */
  tlsAttempts?: number;
  method: string;
  status?: number | null;
  protocol?: string;
  host: string;
  path: string;
  query?: string;
  url?: string;
  referrer?: string | null;
  parentId?: string | null;
  requestHeaders: HeaderMap;
  responseHeaders: HeaderMap;
  requestBody?: string;
  responseBody?: string;
  requestDecodedBody?: string;
  responseDecodedBody?: string;
  /** Base64 of the first bytes of a binary body (decoded when possible), for the hex view. */
  requestBodyBinaryPreview?: string | null;
  responseBodyBinaryPreview?: string | null;
  requestBodySize?: number;
  responseBodySize?: number;
  requestDecodedSize?: number;
  responseDecodedSize?: number;
  requestHttpVersion?: string;
  responseHttpVersion?: string;
  timestamp?: number;
  durationMs?: number;
  error?: string;
  requestEncoding?: string;
  responseEncoding?: string;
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

export interface RequestHeaderDraft {
  name: string;
  value: string;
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

export interface PerformanceData {
  capturedAt: string;
  durationMs?: number;
  requestSize: number | null;
  requestSizeSource: string;
  requestDecodedSize?: number | null;
  requestEncoding: string;
  responseSize: number | null;
  responseSizeSource: string;
  responseDecodedSize?: number | null;
  responseEncoding: string;
  compressionSummary: string;
  potentialCompression: string;
  cacheable: string;
  cacheControl: string;
  expires: string;
  etag: string;
  lastModified: string;
  age: string;
  contentType: string;
}

export interface ProxySettings {
  listenOnAllInterfaces: boolean;
  maxCaptureBodySizeMb: number;
  /** Set for this run by how the app was started ("hermes start"): it wins over the saved setting. */
  listenOverride?: 'local' | 'lan' | null;
}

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

export interface InstalledBrowser {
  id: string;
  name: string;
  family: 'chromium' | 'firefox';
}
