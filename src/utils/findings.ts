import type { HeaderMap, ProxyEntry } from '../types';
import { failureLabel, isCertificateRefusal, isTlsFailure } from './capture';
import { buildEntryUrl, getHeaderValue } from './http';

/**
 * Passive security findings.
 *
 * Every check reads an already captured entry and never sends traffic. Checks flag things worth a closer
 * look; most are leads to investigate (e.g. "this parameter is reflected"), not confirmed vulnerabilities.
 */

export type Severity = 'high' | 'medium' | 'low' | 'info';
export type FindingCategory =
  | 'transport'
  | 'cookies'
  | 'cors'
  | 'headers'
  | 'secrets'
  | 'tokens'
  | 'disclosure'
  | 'attack-surface';

export const SEVERITIES: Severity[] = ['high', 'medium', 'low', 'info'];
const SEVERITY_RANK: Record<Severity, number> = { high: 3, medium: 2, low: 1, info: 0 };
export const severityRank = (severity: Severity) => SEVERITY_RANK[severity];
export const isSeverity = (value: string): value is Severity => value in SEVERITY_RANK;

export interface CheckDefinition {
  id: string;
  title: string;
  severity: Severity;
  category: FindingCategory;
  /** Why it matters and what to try next. */
  description: string;
}

const defineChecks = <T extends Record<string, Omit<CheckDefinition, 'id'>>>(checks: T) =>
  Object.fromEntries(Object.entries(checks).map(([id, check]) => [id, { id, ...check }])) as {
    [K in keyof T]: CheckDefinition & { id: K };
  };

export const CHECKS = defineChecks({
  // Transport
  'cleartext-credentials': {
    title: 'Credentials sent over cleartext HTTP',
    severity: 'high',
    category: 'transport',
    description:
      'Authorization headers, session cookies or passwords travel unencrypted and can be read by anyone on the network path. Check whether the site also answers on HTTPS and redirects / sets HSTS.',
  },
  'mixed-content': {
    title: 'HTTP resource loaded from an HTTPS page',
    severity: 'medium',
    category: 'transport',
    description:
      'An HTTPS page pulled this resource over plain HTTP. A network attacker can tamper with it; scripts and stylesheets loaded this way compromise the whole page.',
  },
  'tls-not-decrypted': {
    title: 'HTTPS traffic not decrypted (certificate refused by the client)',
    severity: 'info',
    category: 'transport',
    description:
      'A client refused the Hermes certificate for this host, so what it sent was never seen and no check ran on it: for this host, no other finding means "not inspected", not "clean". Either the client does not trust the Hermes CA (many runtimes ignore the system certificate store), or it pins the server certificate. If other clients decrypt fine with the same CA, pinning is the likely cause.',
  },
  'basic-auth': {
    title: 'HTTP Basic authentication',
    severity: 'low',
    category: 'transport',
    description:
      'Basic auth resends the reusable password on every request and has no logout or lockout. Check whether it guards anything sensitive and whether the credentials are shared or weak.',
  },

  // Cookies
  'cookie-missing-secure': {
    title: 'Session cookie without Secure',
    severity: 'medium',
    category: 'cookies',
    description:
      'The cookie can be sent over plain HTTP, where it can be intercepted. Session cookies should always carry the Secure attribute.',
  },
  'cookie-missing-httponly': {
    title: 'Session cookie readable from JavaScript',
    severity: 'medium',
    category: 'cookies',
    description:
      'Without HttpOnly, any XSS on this origin can steal the session. Confirm whether client-side code really needs to read it.',
  },
  'cookie-weak-samesite': {
    title: 'Session cookie sent on cross-site requests',
    severity: 'low',
    category: 'cookies',
    description:
      'SameSite is missing or set to None, so browsers (all of them for None, Safari/Firefox when missing) attach the cookie to cross-site requests. Check that state-changing endpoints have CSRF protection.',
  },
  'weak-session-id': {
    title: 'Session identifier is short or a plain number',
    severity: 'medium',
    category: 'cookies',
    description:
      'A session identifier this short can be guessed or counted up to. Ask for a few new sessions and compare the values; then replay a request with a neighbouring value to see whether it opens another session.',
  },

  // CORS
  'cors-null-origin': {
    title: 'CORS allows the "null" origin',
    severity: 'high',
    category: 'cors',
    description:
      'Sandboxed iframes and file:// pages have a null origin, so any attacker page can obtain it. With credentials allowed, this exposes authenticated responses cross-site.',
  },
  'cors-credentialed-origin': {
    title: 'CORS grants credentialed access to another origin',
    severity: 'medium',
    category: 'cors',
    description:
      'The response lets another origin read it with cookies. Replay the request with an arbitrary Origin (e.g. https://evil.example) and with variations (sub.domain.evil, domain.evil) to see whether the origin is just reflected.',
  },

  // Security headers (HTML documents)
  'missing-hsts': {
    title: 'No HSTS on HTTPS pages',
    severity: 'low',
    category: 'headers',
    description:
      'Without Strict-Transport-Security, a first visit or a typed http:// URL can be downgraded and intercepted (SSL stripping).',
  },
  'missing-csp': {
    title: 'No Content Security Policy',
    severity: 'low',
    category: 'headers',
    description: 'No CSP header means no second line of defence if an XSS is found on these pages.',
  },
  'weak-csp': {
    title: 'Content Security Policy allows script injection',
    severity: 'low',
    category: 'headers',
    description:
      "The script policy allows 'unsafe-inline', 'unsafe-eval', wildcards or data: URLs, which defeats most of the XSS protection CSP is meant to give.",
  },
  'missing-clickjacking-protection': {
    title: 'Pages can be framed (clickjacking)',
    severity: 'low',
    category: 'headers',
    description:
      'Neither X-Frame-Options nor CSP frame-ancestors is set. If these pages have one-click actions, an attacker can overlay them in an invisible iframe.',
  },
  'missing-nosniff': {
    title: 'No X-Content-Type-Options: nosniff',
    severity: 'info',
    category: 'headers',
    description: 'Browsers may MIME-sniff responses, which can turn uploaded or reflected content into script.',
  },

  // Secrets
  'secret-exposed': {
    title: 'Secret key in traffic',
    severity: 'high',
    category: 'secrets',
    description:
      'A credential with a well-known format was found in a response or URL. Verify whether it is live and what it grants, then have it rotated.',
  },
  'hardcoded-credential': {
    title: 'Possible hard-coded credential',
    severity: 'medium',
    category: 'secrets',
    description:
      'A password, secret or API key appears to be assigned a literal value in a response (often a JS bundle or config endpoint). Check whether it is real.',
  },
  'google-api-key': {
    title: 'Google API key',
    severity: 'low',
    category: 'secrets',
    description:
      'Google API keys are often meant to be public, but unrestricted keys can be abused for billable APIs. Check which APIs it enables and whether it is restricted by referrer.',
  },

  // Tokens
  'token-in-url': {
    title: 'Token or password in the URL',
    severity: 'medium',
    category: 'tokens',
    description:
      'URLs end up in logs, browser history, proxies and Referer headers sent to third parties. Secrets should travel in headers or the body.',
  },
  'jwt-alg-none': {
    title: 'Unsigned JWT (alg: none)',
    severity: 'high',
    category: 'tokens',
    description:
      'The token is not signed. If the server accepts it, anyone can forge claims: try editing the payload and replaying.',
  },
  'jwt-no-expiry': {
    title: 'JWT without expiry',
    severity: 'medium',
    category: 'tokens',
    description: 'The token has no exp claim, so a leaked token stays valid forever unless the server tracks revocation.',
  },
  'jwt-long-lived': {
    title: 'Long-lived JWT',
    severity: 'low',
    category: 'tokens',
    description: 'The token stays valid for more than a week, widening the window in which a stolen token is useful.',
  },

  // Information disclosure
  'sql-error': {
    title: 'Database error in response',
    severity: 'high',
    category: 'disclosure',
    description:
      'A raw SQL error leaked into the response, a strong hint of SQL injection. Find which input caused it and test it with quotes and boolean payloads.',
  },
  'file-contents-disclosed': {
    title: 'System file contents in response',
    severity: 'high',
    category: 'disclosure',
    description:
      'The response contains the contents of a system file such as /etc/passwd: a sign of local file inclusion or path traversal. Find the parameter that holds a file name and replay it with other paths (application source, configuration, keys).',
  },
  'interactive-debugger': {
    title: 'Interactive debugger exposed',
    severity: 'high',
    category: 'disclosure',
    description:
      'The Werkzeug debugger is on, with its console enabled. Anyone who gets or computes its PIN runs Python on the server, and every error page shows source code. Check for /console, and whether the PIN prompt is really enforced.',
  },
  'debug-mode': {
    title: 'Framework debug page',
    severity: 'medium',
    category: 'disclosure',
    description:
      'The application runs in debug mode: its error pages show source code, settings and environment values. Trigger errors on other endpoints and read what each page reveals.',
  },
  'graphql-introspection': {
    title: 'GraphQL introspection enabled',
    severity: 'low',
    category: 'disclosure',
    description:
      'The API answers introspection queries, so its whole schema can be read: every type, query and mutation, including those the front end never calls. Read it for admin or debug operations and test each one for access control.',
  },
  'sensitive-file': {
    title: 'Sensitive file served',
    severity: 'high',
    category: 'disclosure',
    description:
      'A file that usually holds secrets or source code (.git, .env, backups, phpinfo, actuator endpoints) was served successfully. Review its content.',
  },
  'stack-trace': {
    title: 'Stack trace in response',
    severity: 'medium',
    category: 'disclosure',
    description:
      'Stack traces reveal frameworks, file paths and code structure, and point to inputs the application does not handle. Note which request triggered it.',
  },
  'directory-listing': {
    title: 'Directory listing enabled',
    severity: 'low',
    category: 'disclosure',
    description: 'The server lists directory contents. Browse it for backups, configuration and unlinked files.',
  },
  'version-disclosure': {
    title: 'Software version disclosed',
    severity: 'info',
    category: 'disclosure',
    description: 'Headers reveal the server software and version. Check it against known vulnerabilities.',
  },
  'source-map': {
    title: 'JavaScript source maps available',
    severity: 'info',
    category: 'disclosure',
    description:
      'Source maps expose the original front-end source, including comments, internal API routes and feature flags. Worth downloading and reading.',
  },

  // Attack surface: leads to test by hand
  'xss-unescaped-reflection': {
    title: 'Input reflected unescaped in HTML',
    severity: 'high',
    category: 'attack-surface',
    description:
      'A query parameter containing HTML special characters appears verbatim in the HTML response. This is very likely exploitable XSS; confirm with a harmless payload.',
  },
  'open-redirect': {
    title: 'Redirect target taken from a parameter',
    severity: 'medium',
    category: 'attack-surface',
    description:
      'The redirect goes to a URL supplied in the query string. Replay it with an external URL (and //evil.example, /\\evil.example) to check for an open redirect.',
  },
  'reflected-input': {
    title: 'Input reflected in HTML',
    severity: 'low',
    category: 'attack-surface',
    description:
      'A query parameter value appears in the HTML response. Replay it with characters like < > " \' to see whether they come back unescaped (XSS).',
  },
  'idor-candidate': {
    title: 'Authenticated request referencing an object ID',
    severity: 'info',
    category: 'attack-surface',
    description:
      "The request is authenticated and addresses an object by ID. Replay it with another user's ID, or with another user's session, to test for broken access control (IDOR).",
  },
  'interesting-endpoint': {
    title: 'Admin, debug or API documentation endpoint',
    severity: 'info',
    category: 'attack-surface',
    description:
      'Administrative, debug and API description endpoints are high-value targets. Check what they expose and whether they require authentication.',
  },
  'server-error': {
    title: 'Server error (5xx)',
    severity: 'info',
    category: 'attack-surface',
    description:
      'The server failed on this input. Unhandled errors often point to injection points or fragile parsing; look at what made this request different.',
  },
});

export type CheckId = keyof typeof CHECKS;

export interface Finding {
  checkId: CheckId;
  entryId: string;
  /** Distinguishes several issues of the same check on one host (cookie name, parameter, path template...). */
  subject: string;
  evidence: string;
}

export interface IssueOccurrence {
  entryId: string;
  method: string;
  url: string;
  evidence: string;
}

/** A finding grouped across requests: one check, on one host, about one subject. */
export interface Issue {
  key: string;
  check: CheckDefinition;
  host: string;
  subject: string;
  occurrences: IssueOccurrence[];
}

// ---------------------------------------------------------------------------
// Helpers

const MAX_SCANNED_BODY = 1_000_000;
const MAX_EVIDENCE = 160;

const rawHeader = (headers: HeaderMap | undefined, name: string) => {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key ? headers[key] : undefined;
};

/** Set-Cookie headers, whether captured as an array or joined with ", " (HAR import). */
const getSetCookies = (headers: HeaderMap | undefined): string[] => {
  const value = rawHeader(headers, 'set-cookie');
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map(String);
  // Split on commas that start a new "name=" pair, not on commas inside Expires dates.
  return String(value).split(/,\s*(?=[^;=\s,]+=)/);
};

const hostName = (host: string) => host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();

const isLoopback = (host: string) => {
  const name = hostName(host);
  return name === 'localhost' || name.endsWith('.localhost') || name === '::1' || /^127\./.test(name);
};

const isHttps = (entry: ProxyEntry) => /^(https|wss):?$/i.test(entry.protocol || '');
const isCleartext = (entry: ProxyEntry) => /^(http|ws):?$/i.test(entry.protocol || '');

const truncate = (text: string, max = MAX_EVIDENCE) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** Keeps enough of a secret to recognise it without putting the whole thing on screen. */
export const redact = (secret: string) =>
  secret.length <= 12 ? `${secret.slice(0, 2)}…` : `${secret.slice(0, 6)}…${secret.slice(-4)}`;

const contentType = (entry: ProxyEntry) => getHeaderValue(entry.responseHeaders, 'content-type').toLowerCase();

const isTextual = (type: string) =>
  !type || /text\/|json|javascript|ecmascript|xml|html|x-www-form-urlencoded|graphql|yaml|csv/.test(type);

const responseText = (entry: ProxyEntry) => {
  if (!isTextual(contentType(entry))) return '';
  const body = entry.responseDecodedBody || entry.responseBody || '';
  return body.length > MAX_SCANNED_BODY ? body.slice(0, MAX_SCANNED_BODY) : body;
};

const requestText = (entry: ProxyEntry) => {
  const body = entry.requestDecodedBody || entry.requestBody || '';
  return body.length > MAX_SCANNED_BODY ? body.slice(0, MAX_SCANNED_BODY) : body;
};

const isHtmlDocument = (entry: ProxyEntry) =>
  typeof entry.status === 'number' && entry.status >= 200 && entry.status < 300 && contentType(entry).includes('text/html');

const queryParams = (entry: ProxyEntry) => {
  const query = (entry.query || '').replace(/^\?/, '');
  if (!query) return [] as Array<[string, string]>;
  try {
    return Array.from(new URLSearchParams(query).entries());
  } catch {
    return [];
  }
};

const STATIC_PATH = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|css|js|mjs|map|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg)$/i;

const isAuthenticated = (entry: ProxyEntry) =>
  Boolean(getHeaderValue(entry.requestHeaders, 'authorization') || getHeaderValue(entry.requestHeaders, 'cookie'));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `/users/42/orders/9f1c…` -> `/users/{id}/orders/{uuid}` so similar requests group together. */
export const pathTemplate = (path: string) =>
  (path || '/')
    .split('/')
    .map((segment) => {
      if (/^\d+$/.test(segment)) return '{id}';
      if (UUID.test(segment)) return '{uuid}';
      if (/^[0-9a-f]{16,}$/i.test(segment)) return '{hex}';
      return segment;
    })
    .join('/');

// ---------------------------------------------------------------------------
// Cookies

interface ParsedCookie {
  name: string;
  value: string;
  attributes: Map<string, string>;
}

const parseSetCookie = (header: string): ParsedCookie | null => {
  const [pair, ...attrs] = header.split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const attributes = new Map<string, string>();
  for (const attr of attrs) {
    const [key, ...rest] = attr.split('=');
    if (key.trim()) attributes.set(key.trim().toLowerCase(), rest.join('=').trim());
  }
  return { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), attributes };
};

const SESSION_COOKIE = /sess|(^|[_.-])sid$|^sid|auth|token|jwt|login|remember|identity/i;
const CSRF_COOKIE = /csrf|xsrf/i;
/** A cookie whose name says it holds the session identifier itself, not a flag about the session. */
const SESSION_ID_COOKIE = /(?:sess(?:ion)?|sid)(?:[_-]?id)?$/i;

const isDeletionCookie = (cookie: ParsedCookie) => {
  if (!cookie.value || cookie.value === '""' || /^deleted$/i.test(cookie.value)) return true;
  const maxAge = cookie.attributes.get('max-age');
  if (maxAge !== undefined && Number(maxAge) <= 0) return true;
  const expires = cookie.attributes.get('expires');
  if (expires) {
    const time = Date.parse(expires);
    if (Number.isFinite(time) && time < Date.now()) return true;
  }
  return false;
};

// ---------------------------------------------------------------------------
// JWT

// Starts only where a run of token characters starts: from inside a run ("eyJa-eyJa-…"), each
// start would read the rest of the run again, and the time would grow with the square of its length.
const JWT_PATTERN = /(?<![\w-])eyJ[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]*/g;

const decodeBase64Url = (input: string) => {
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=');
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};

export const decodeJwt = (token: string) => {
  const [header, payload] = token.split('.');
  try {
    const parsedHeader = JSON.parse(decodeBase64Url(header));
    const parsedPayload = JSON.parse(decodeBase64Url(payload));
    if (!parsedHeader || typeof parsedHeader !== 'object' || !parsedPayload || typeof parsedPayload !== 'object') {
      return null;
    }
    return { header: parsedHeader as Record<string, unknown>, payload: parsedPayload as Record<string, unknown> };
  } catch {
    return null;
  }
};

const formatLifetime = (seconds: number) => {
  const days = seconds / 86400;
  if (days >= 365) return `${Math.round(days / 365)}y`;
  if (days >= 1) return `${Math.round(days)}d`;
  return `${Math.round(seconds / 3600)}h`;
};

// ---------------------------------------------------------------------------
// Secret patterns

export const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp; checkId: CheckId }> = [
  { name: 'AWS access key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, checkId: 'secret-exposed' },
  {
    name: 'Private key',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/,
    checkId: 'secret-exposed',
  },
  {
    name: 'GitHub token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/,
    checkId: 'secret-exposed',
  },
  { name: 'Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/, checkId: 'secret-exposed' },
  { name: 'Stripe secret key', pattern: /\b[rs]k_live_[A-Za-z0-9]{20,}/, checkId: 'secret-exposed' },
  { name: 'Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/, checkId: 'secret-exposed' },
  { name: 'OpenAI API key', pattern: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/, checkId: 'secret-exposed' },
  { name: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/, checkId: 'google-api-key' },
];

// A literal, at least 8 chars, mixing letters and digits, assigned to a secret-sounding name.
export const HARDCODED_CREDENTIAL =
  /\b(password|passwd|secret|client_?secret|api_?key|apikey|access_?token|auth_?token|private_?key)["']?\s*[:=]\s*["']((?=[^"'\s]*\d)(?=[^"'\s]*[A-Za-z])[^"'\s]{8,})["']/i;

const SENSITIVE_PARAM =
  /^(pass(word|wd)?|pwd|secret|client_secret|token|access_token|id_token|refresh_token|auth|api_?key|apikey|session(id)?|sid|jwt)$/i;

// ---------------------------------------------------------------------------
// Disclosure patterns

const SQL_ERRORS = [
  /You have an error in your SQL syntax[^\n<]*/i,
  /\bORA-\d{5}\b[^\n<]*/,
  /\bSQLSTATE\[\w+\][^\n<]*/,
  /\bPG::\w+Error\b[^\n<]*/,
  /\bunterminated quoted string at or near[^\n<]*/i,
  /\bSQLite3?::\w*Exception\b[^\n<]*/,
  /\bUnclosed quotation mark after the character string[^\n<]*/i,
  /\bsyntax error at or near "[^"]*"/i,
  /\bjava\.sql\.SQL\w*Exception\b[^\n<]*/,
  /\b(?:sqlite3|psycopg2|pymysql|MySQLdb|cx_Oracle|pyodbc)\.(?:\w+\.)?\w*Error\b[^\n<]{0,200}/,
  /\bmysqli_sql_exception\b[^\n<]{0,200}/,
  /\bSQLITE_ERROR\b[^\n<]{0,200}/,
];

/** Lines of /etc/passwd, and the head of a Windows win.ini. */
const SYSTEM_FILES = [/\broot:[x*]?:0:0:[^\n:]{0,80}:[^\n:]{0,80}:[^\n<]{0,80}/, /; for 16-bit app support\r?\n\[fonts\]/i];

/** The script block every Werkzeug debugger page carries; EVALEX says whether its console is on. */
const WERKZEUG_DEBUGGER = /\bEVALEX = true,/;
const DEBUG_PAGES: Array<{ name: string; pattern: RegExp }> = [
  { name: 'Werkzeug', pattern: /\/\/ Werkzeug Debugger<\/title>/ },
  { name: 'Django', pattern: /You're seeing this error because you have <code>DEBUG = True<\/code>/ },
  { name: 'Whoops', pattern: /<title>Whoops! There was an error\.<\/title>/ },
  { name: 'Rails', pattern: /<title>Action Controller: Exception caught<\/title>/ },
  { name: 'Symfony', pattern: /class="sf-toolbar/ },
  { name: 'ASP.NET', pattern: /<b>Description: <\/b>An unhandled exception occurred during the execution of the current web request/ },
];

const GRAPHQL_INTROSPECTION = /^\s*\{\s*"data"\s*:\s*\{\s*"__schema"\s*:\s*\{/;

// These read whole response bodies, sent by any server: none may read a stretch of text more than a
// bounded number of times. Two `.*` on the same line, or `\s+` that can run across lines, take a time
// that grows with the square (or the cube) of the body.
const STACK_TRACES = [
  /Traceback \(most recent call last\):/,
  /\bat [\w$.]+\([\w$]+\.java:\d+\)/,
  /\bat [\w.<>`]+\([^()\n]*\) in [^\n]{1,260}?\.cs:line \d+/,
  /\b(?:Fatal error|Warning|Parse error)<\/b>:?.{0,200} on line <b>\d+/i,
  /\b(?:Fatal error|Uncaught \w*Exception):? .{0,200} in \/[^\s]+\.php(?: on line |:)\d+/i,
  /\n[ \t]+at (?:[\w$.<>]+ )?\(?(?:\/|[A-Z]:\\|node:internal)[^\n)]*:\d+:\d+\)?/,
  /\bSystem\.\w+Exception:/,
];

const SENSITIVE_FILE =
  /(?:^|\/)(?:\.git\/(?:HEAD|config)|\.env(?:\.[\w-]+)?|\.DS_Store|\.htpasswd|wp-config\.php\.(?:bak|old|save|orig)|[\w.-]+\.(?:sql|bak|old|swp))$/i;
const SENSITIVE_HTML_ENDPOINT = /(?:^|\/)(?:phpinfo\.php|server-status|server-info)$/i;
const ACTUATOR = /\/actuator\/(?:env|heapdump|configprops|mappings|beans|threaddump|loggers)$/i;

const INTERESTING_ENDPOINT =
  /(?:^|\/)(admin(?:istrator)?|debug|_debug|__debug__|internal|actuator|swagger(?:-ui)?|api-docs|openapi(?:\.json|\.ya?ml)?|graphql|graphiql|phpmyadmin|console|management|metrics)(?=\/|$|\.)/i;

const VERSION_HEADERS = ['server', 'x-powered-by', 'x-aspnet-version', 'x-aspnetmvc-version', 'x-generator', 'x-runtime-version'];

// ---------------------------------------------------------------------------
// Checks

type Emit = (checkId: CheckId, subject: string, evidence: string) => void;

const checkTransport = (entry: ProxyEntry, emit: Emit) => {
  const authorization = getHeaderValue(entry.requestHeaders, 'authorization');
  if (/^basic\s/i.test(authorization) && isHttps(entry)) {
    let user = '';
    try {
      user = atob(authorization.replace(/^basic\s+/i, '')).split(':')[0];
    } catch {
      // Not valid base64: still Basic auth.
    }
    emit('basic-auth', '', user ? `user "${user}"` : 'Authorization: Basic');
  }

  if (!isCleartext(entry) || isLoopback(entry.host)) return;

  const leaks: string[] = [];
  if (authorization) leaks.push(`Authorization: ${authorization.split(/\s+/)[0]} …`);
  const sessionCookies = getHeaderValue(entry.requestHeaders, 'cookie')
    .split(';')
    .map((pair) => pair.split('=')[0].trim())
    .filter((name) => name && SESSION_COOKIE.test(name));
  if (sessionCookies.length) leaks.push(`session cookie ${sessionCookies.join(', ')}`);
  const params = queryParams(entry);
  const body = requestText(entry);
  if (params.some(([name]) => /^pass(word|wd)?$|^pwd$/i.test(name)) || /(^|[&"'\s{,])pass(word|wd)?["']?\s*[=:]/i.test(body)) {
    leaks.push('password field');
  }
  if (leaks.length) emit('cleartext-credentials', '', leaks.join('; '));

  const referrer = entry.referrer || getHeaderValue(entry.requestHeaders, 'referer');
  if (/^https:\/\//i.test(referrer || '') && entry.kind !== 'websocket') {
    emit('mixed-content', '', `loaded from ${truncate(referrer || '', 100)}`);
  }
};

const checkCookies = (entry: ProxyEntry, emit: Emit) => {
  for (const header of getSetCookies(entry.responseHeaders)) {
    const cookie = parseSetCookie(header);
    if (!cookie || isDeletionCookie(cookie) || !SESSION_COOKIE.test(cookie.name)) continue;
    const attributes = header.split(';').slice(1).join(';').trim();
    const evidence = truncate(`Set-Cookie: ${cookie.name}=${redact(cookie.value)}${attributes ? `; ${attributes}` : ''}`);
    if (SESSION_ID_COOKIE.test(cookie.name) && (cookie.value.length < 8 || /^\d{1,12}$/.test(cookie.value))) {
      emit('weak-session-id', cookie.name, `Set-Cookie: ${cookie.name}=${cookie.value} (${cookie.value.length} characters)`);
    }
    if (isHttps(entry) && !cookie.attributes.has('secure')) emit('cookie-missing-secure', cookie.name, evidence);
    if (!cookie.attributes.has('httponly') && !CSRF_COOKIE.test(cookie.name)) {
      emit('cookie-missing-httponly', cookie.name, evidence);
    }
    const sameSite = (cookie.attributes.get('samesite') || '').toLowerCase();
    if (!sameSite || sameSite === 'none') emit('cookie-weak-samesite', cookie.name, evidence);
  }
};

const checkCors = (entry: ProxyEntry, emit: Emit) => {
  const allowOrigin = getHeaderValue(entry.responseHeaders, 'access-control-allow-origin').trim();
  if (!allowOrigin) return;
  const credentials = getHeaderValue(entry.responseHeaders, 'access-control-allow-credentials').trim().toLowerCase() === 'true';
  const evidence = `Access-Control-Allow-Origin: ${allowOrigin}${credentials ? ', Allow-Credentials: true' : ''}`;
  if (allowOrigin.toLowerCase() === 'null') {
    emit('cors-null-origin', '', evidence);
    return;
  }
  if (!credentials || allowOrigin === '*') return;
  try {
    if (hostName(new URL(allowOrigin).host) === hostName(entry.host)) return;
  } catch {
    // Not a URL: still worth a look.
  }
  emit('cors-credentialed-origin', allowOrigin, evidence);
};

const UNSAFE_SCRIPT_SOURCE = /'unsafe-inline'|'unsafe-eval'|(?:^|\s)(?:\*|data:|https?:)(?=\s|$)/;

const checkSecurityHeaders = (entry: ProxyEntry, emit: Emit) => {
  if (!isHtmlDocument(entry)) return;
  const headers = entry.responseHeaders;
  if (isHttps(entry) && !getHeaderValue(headers, 'strict-transport-security')) {
    emit('missing-hsts', '', 'no Strict-Transport-Security header');
  }

  const csp = getHeaderValue(headers, 'content-security-policy');
  const directives = new Map(
    csp
      .split(';')
      .map((directive) => directive.trim().split(/\s+/))
      .filter((parts) => parts[0])
      .map(([name, ...values]) => [name.toLowerCase(), values.join(' ')] as const),
  );
  if (!csp) {
    emit('missing-csp', '', 'no Content-Security-Policy header');
  } else {
    const scriptName = directives.has('script-src') ? 'script-src' : directives.has('default-src') ? 'default-src' : null;
    const scriptPolicy = scriptName ? directives.get(scriptName) || '' : '';
    // 'unsafe-inline' is ignored by browsers when a nonce or hash is present.
    const neutralised = /'nonce-|'sha(256|384|512)-|'strict-dynamic'/.test(scriptPolicy);
    const policyToCheck = neutralised ? scriptPolicy.replace(/'unsafe-inline'/g, '') : scriptPolicy;
    if (!scriptName) {
      emit('weak-csp', '', 'no script-src or default-src directive');
    } else if (UNSAFE_SCRIPT_SOURCE.test(policyToCheck)) {
      emit('weak-csp', '', truncate(`${scriptName} ${scriptPolicy}`));
    }
  }

  if (!getHeaderValue(headers, 'x-frame-options') && !directives.has('frame-ancestors')) {
    emit('missing-clickjacking-protection', '', 'no X-Frame-Options or frame-ancestors');
  }
  if (getHeaderValue(headers, 'x-content-type-options').toLowerCase() !== 'nosniff') {
    emit('missing-nosniff', '', 'no X-Content-Type-Options: nosniff');
  }
};

const checkSecrets = (entry: ProxyEntry, body: string, emit: Emit) => {
  const sources: Array<[string, string]> = [
    ['response', body],
    ['URL', entry.query || ''],
  ];
  for (const [where, text] of sources) {
    if (!text) continue;
    for (const { name, pattern, checkId } of SECRET_PATTERNS) {
      const match = pattern.exec(text);
      if (match) emit(checkId, name, `${name} in ${where}: ${redact(match[0])}`);
    }
  }
  const hardcoded = body ? HARDCODED_CREDENTIAL.exec(body) : null;
  if (hardcoded) emit('hardcoded-credential', hardcoded[1].toLowerCase(), `${hardcoded[1]}: "${redact(hardcoded[2])}"`);
};

const checkTokens = (entry: ProxyEntry, body: string, emit: Emit) => {
  for (const [name, value] of queryParams(entry)) {
    JWT_PATTERN.lastIndex = 0;
    if (value && (SENSITIVE_PARAM.test(name) || JWT_PATTERN.test(value))) {
      emit('token-in-url', name, `${name}=${redact(value)}`);
    }
  }

  const tokens = new Set<string>();
  const sources = [
    getHeaderValue(entry.requestHeaders, 'authorization'),
    getHeaderValue(entry.requestHeaders, 'cookie'),
    entry.query || '',
    getSetCookies(entry.responseHeaders).join('\n'),
    body,
  ];
  for (const source of sources) {
    for (const match of source.matchAll(JWT_PATTERN)) {
      tokens.add(match[0]);
      if (tokens.size >= 5) break;
    }
  }

  for (const token of tokens) {
    const decoded = decodeJwt(token);
    if (!decoded) continue;
    const { header, payload } = decoded;
    const issuer = typeof payload.iss === 'string' ? payload.iss : '';
    const label = `JWT ${redact(token)}${issuer ? ` (iss ${issuer})` : ''}`;
    if (String(header.alg || '').toLowerCase() === 'none') emit('jwt-alg-none', issuer, label);
    const exp = Number(payload.exp);
    if (!('exp' in payload) || !Number.isFinite(exp)) {
      emit('jwt-no-expiry', issuer, label);
      continue;
    }
    const issuedAt = Number.isFinite(Number(payload.iat))
      ? Number(payload.iat)
      : Math.floor((entry.timestamp ?? Date.now()) / 1000);
    const lifetime = exp - issuedAt;
    if (lifetime > 7 * 86400) emit('jwt-long-lived', issuer, `${label}, valid ${formatLifetime(lifetime)}`);
  }
};

const checkDisclosure = (entry: ProxyEntry, body: string, emit: Emit) => {
  for (const name of VERSION_HEADERS) {
    const value = getHeaderValue(entry.responseHeaders, name);
    if (value && (/\d\.\d/.test(value) || name !== 'server')) {
      emit('version-disclosure', `${name}: ${value}`, truncate(`${name}: ${value}`));
    }
  }

  const status = entry.status ?? 0;
  const ok = status >= 200 && status < 300;
  const path = entry.path || '';
  const type = contentType(entry);

  if (ok) {
    const htmlExpected = SENSITIVE_HTML_ENDPOINT.test(path);
    // A 200 HTML page for /.env is usually a soft 404 (SPA fallback), so only trust non-HTML files.
    if (htmlExpected || ACTUATOR.test(path) || (SENSITIVE_FILE.test(path) && !type.includes('text/html'))) {
      emit('sensitive-file', path, `${status} ${path} (${type || 'no content type'})`);
    }
    if (
      getHeaderValue(entry.responseHeaders, 'sourcemap') ||
      getHeaderValue(entry.responseHeaders, 'x-sourcemap') ||
      /\.js\.map$/i.test(path) ||
      (/javascript/.test(type) && /\/[/*]# sourceMappingURL=(?!data:)/.test(body.slice(-500)))
    ) {
      emit('source-map', '', path);
    }
    if (type.includes('text/html') && /<title>\s*Index of \//i.test(body)) {
      emit('directory-listing', path, `Index of ${path}`);
    }
  }

  if (!body) return;
  for (const pattern of SQL_ERRORS) {
    const match = pattern.exec(body);
    if (match) {
      emit('sql-error', pathTemplate(path), truncate(match[0]));
      break;
    }
  }
  for (const pattern of STACK_TRACES) {
    const match = pattern.exec(body);
    if (match) {
      emit('stack-trace', pathTemplate(path), truncate(match[0]));
      break;
    }
  }
  for (const pattern of SYSTEM_FILES) {
    const match = pattern.exec(body);
    if (match) {
      emit('file-contents-disclosed', pathTemplate(path), truncate(match[0]));
      break;
    }
  }
  if (WERKZEUG_DEBUGGER.test(body) && body.includes('__debugger__')) {
    emit('interactive-debugger', '', `${status || '—'} ${path}: Werkzeug debugger, console enabled (EVALEX = true)`);
  } else {
    const page = DEBUG_PAGES.find(({ pattern }) => pattern.test(body));
    if (page) emit('debug-mode', page.name, `${status || '—'} ${path}: ${page.name} debug page`);
  }
  if (GRAPHQL_INTROSPECTION.test(body.slice(0, 200))) {
    emit('graphql-introspection', pathTemplate(path), `${entry.method} ${path}: the response starts with {"data":{"__schema":…`);
  }
};

const IGNORED_REFLECTIONS = new Set(['true', 'false', 'null', 'undefined', 'json', 'html', 'utf-8', 'utf8']);

const checkAttackSurface = (entry: ProxyEntry, body: string, emit: Emit) => {
  const path = entry.path || '/';
  const status = entry.status ?? 0;
  const params = queryParams(entry);

  if (status >= 500) emit('server-error', `${entry.method} ${pathTemplate(path)}`, `${status} ${entry.method} ${path}`);

  const endpoint = INTERESTING_ENDPOINT.exec(path);
  if (endpoint) emit('interesting-endpoint', endpoint[1].toLowerCase(), `${status || '—'} ${path}`);

  if (status >= 300 && status < 400) {
    const location = getHeaderValue(entry.responseHeaders, 'location');
    if (location) {
      for (const [name, value] of params) {
        if (value.length < 4 || !/^(https?:)?\/\//i.test(value)) continue;
        if (location === value || location.startsWith(value)) {
          emit('open-redirect', name, `${name}=${truncate(value, 80)} → Location: ${truncate(location, 80)}`);
          break;
        }
      }
    }
  }

  if (isAuthenticated(entry) && !STATIC_PATH.test(path)) {
    const template = pathTemplate(path);
    const idParam = params.find(([name, value]) => /(^|_)(id|uid|uuid)$|^(user|account|order|doc|customer)_?id$/i.test(name) && value);
    if (template !== path || idParam) {
      const shown = idParam ? `${template}?${idParam[0]}={id}` : template;
      emit('idor-candidate', `${entry.method} ${shown}`, `${entry.method} ${path}${idParam ? `?${idParam[0]}=${idParam[1]}` : ''}`);
    }
  }

  if (!body || !isHtmlDocument(entry)) return;
  for (const [name, value] of params) {
    if (value.length < 4 || value.length > 300 || IGNORED_REFLECTIONS.has(value.toLowerCase())) continue;
    if (!body.includes(value)) continue;
    if (/[<>"]/.test(value)) {
      emit('xss-unescaped-reflection', name, `${name}=${truncate(value, 80)} reflected as-is`);
    } else if (/[a-z]/i.test(value)) {
      emit('reflected-input', name, `${name}=${truncate(value, 80)}`);
    }
  }
};

// ---------------------------------------------------------------------------
// Public API

const IGNORED_HOSTS = new Set(['hermes.proxy']);

// Entries are replaced (new object) whenever they change, so a WeakMap cache stays correct.
const findingsCache = new WeakMap<ProxyEntry, Finding[]>();

export const analyzeEntry = (captured: ProxyEntry): Finding[] => {
  if (IGNORED_HOSTS.has(hostName(captured.host || ''))) return [];
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const emit: Emit = (checkId, subject, evidence) => {
    const key = `${checkId}\u0000${subject}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ checkId, entryId: captured.id, subject, evidence });
  };

  // A handshake the client gave up on: there is no request to check, and that is the finding.
  if (isTlsFailure(captured)) {
    if (isCertificateRefusal(captured.failure)) {
      const attempts = captured.tlsAttempts ?? 1;
      emit('tls-not-decrypted', '', `${failureLabel(captured.failure)}${attempts > 1 ? `, ${attempts} handshakes` : ''}`);
    }
    return findings;
  }

  // A response Hermes made up because it could not reach the server says nothing about the server.
  const entry: ProxyEntry =
    captured.failure === 'upstream'
      ? { ...captured, status: undefined, responseHeaders: {}, responseBody: '', responseDecodedBody: undefined }
      : captured;

  const body = entry.kind === 'websocket' ? '' : responseText(entry);
  checkTransport(entry, emit);
  checkTokens(entry, body, emit);
  if (entry.kind !== 'websocket') {
    checkCookies(entry, emit);
    checkCors(entry, emit);
    checkSecurityHeaders(entry, emit);
    checkSecrets(entry, body, emit);
    checkDisclosure(entry, body, emit);
    checkAttackSurface(entry, body, emit);
  }
  return findings;
};

export const getEntryFindings = (entry: ProxyEntry): Finding[] => {
  let findings = findingsCache.get(entry);
  if (!findings) {
    findings = analyzeEntry(entry);
    findingsCache.set(entry, findings);
  }
  return findings;
};

export const getEntryMaxSeverity = (entry: ProxyEntry): Severity | null => {
  let best: Severity | null = null;
  for (const finding of getEntryFindings(entry)) {
    const severity = CHECKS[finding.checkId].severity;
    if (!best || SEVERITY_RANK[severity] > SEVERITY_RANK[best]) best = severity;
  }
  return best;
};

/** Does a `finding:` filter value match this finding? Matches check ids and categories, or anything for "any". */
export const findingMatches = (finding: Finding, value: string) => {
  const needle = value.toLowerCase();
  if (needle === 'any' || needle === '*' || needle === 'yes') return true;
  const check = CHECKS[finding.checkId];
  return check.id.includes(needle) || check.category === needle;
};

/**
 * The host an issue is filed under, with its port when it is not the usual one for the protocol:
 * two applications on two ports of one machine have nothing in common.
 */
const siteOf = (entry: ProxyEntry) => {
  const host = (entry.host || '').toLowerCase();
  const port = /:(\d+)$/.exec(host)?.[1];
  if (!port || port === (isCleartext(entry) ? '80' : '443')) return hostName(host);
  return host;
};

export const issueKey = (checkId: string, host: string, subject: string) => `${checkId}|${host}|${subject}`;

/** Groups the findings of all entries into issues, most severe and most frequent first. */
export const collectIssues = (entries: ProxyEntry[]): Issue[] => {
  const issues = new Map<string, Issue>();
  for (const entry of entries) {
    for (const finding of getEntryFindings(entry)) {
      const host = siteOf(entry);
      const key = issueKey(finding.checkId, host, finding.subject);
      let issue = issues.get(key);
      if (!issue) {
        issue = { key, check: CHECKS[finding.checkId], host, subject: finding.subject, occurrences: [] };
        issues.set(key, issue);
      }
      issue.occurrences.push({
        entryId: entry.id,
        method: entry.kind === 'websocket' ? 'WS' : entry.method,
        url: buildEntryUrl(entry),
        evidence: finding.evidence,
      });
    }
  }
  return Array.from(issues.values()).sort(
    (a, b) =>
      SEVERITY_RANK[b.check.severity] - SEVERITY_RANK[a.check.severity] ||
      a.check.title.localeCompare(b.check.title) ||
      a.host.localeCompare(b.host) ||
      b.occurrences.length - a.occurrences.length,
  );
};

/** A Markdown report of the given issues, for pasting into a ticket or notes. */
export const issuesToMarkdown = (issues: Issue[]) => {
  const lines = ['# Hermes Proxy findings', ''];
  for (const severity of SEVERITIES) {
    const group = issues.filter((issue) => issue.check.severity === severity);
    if (!group.length) continue;
    lines.push(`## ${severity[0].toUpperCase()}${severity.slice(1)} (${group.length})`, '');
    for (const issue of group) {
      lines.push(`### ${issue.check.title} — ${issue.host}${issue.subject ? ` (${issue.subject})` : ''}`, '');
      lines.push(issue.check.description, '');
      for (const occurrence of issue.occurrences.slice(0, 10)) {
        lines.push(`- \`${occurrence.method} ${occurrence.url}\` — ${occurrence.evidence}`);
      }
      if (issue.occurrences.length > 10) lines.push(`- … and ${issue.occurrences.length - 10} more requests`);
      lines.push('');
    }
  }
  return lines.join('\n').trimEnd() + '\n';
};
