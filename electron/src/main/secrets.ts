/**
 * Keeps credentials out of what the control API hands to scripts and AI agents.
 *
 * A secret found in captured traffic is shown as a placeholder, `{{secret:7}}`, and the same value
 * gets the same placeholder everywhere, so a reader can still tell that the token a login returned
 * is the one a later request sent. A replay can use the placeholder: Hermes puts the value back
 * itself, so whoever drives the replay never has to see it.
 *
 * What counts as a secret: credentials in headers and cookies, values named like credentials in
 * URLs, forms, JSON, XML and HTML fields, well-known token formats anywhere in text, and any value
 * already recognised as a secret elsewhere in the capture. No Electron imports, so it can be unit tested.
 */
import type { HeaderMap, ProxyEntry } from './types';
import { HARDCODED_CREDENTIAL, SECRET_PATTERNS, redact as partialMask } from '../../../src/utils/findings';
import { getHeaderValue } from './http';

// ---------------------------------------------------------------------------
// Placeholders and the vault that remembers what they stand for

const PLACEHOLDER = /\{\{secret:(\d+)\}\}/g;
const WHOLE_PLACEHOLDER = /^\{\{secret:\d+\}\}$/;

export const hasPlaceholder = (text: string) => {
  PLACEHOLDER.lastIndex = 0;
  return PLACEHOLDER.test(text);
};

/** How many different secrets a piece of output refers to. */
export const countPlaceholders = (texts: string[]) => {
  const ids = new Set<string>();
  for (const text of texts) for (const match of text.matchAll(PLACEHOLDER)) ids.add(match[1]);
  return ids.size;
};

/**
 * Whether a value is distinctive enough to be hidden wherever it turns up, not just where it was
 * found: long, without spaces, and not a plain word.
 */
const isDistinctive = (value: string) =>
  value.length >= 16 &&
  !/\s/.test(value) &&
  ((/\d/.test(value) && /[A-Za-z]/.test(value)) || (value.length >= 24 && /[a-z]/.test(value) && /[A-Z]/.test(value)));

/**
 * Whether a value reads as generated rather than written: "enable-new-checkout-v2" names something,
 * "AIzaSyD4e5F6g7H8i9" does not. A long stretch mixing letters and digits is what gives it away.
 */
const looksGenerated = (value: string) =>
  value.length >= 16 &&
  !/\s/.test(value) &&
  value.split(/[^A-Za-z0-9+=]+/).some((run) => run.length >= 12 && /\d/.test(run) && /[A-Za-z]/.test(run));

// ---------------------------------------------------------------------------
// Finding known values in any text

/**
 * An Aho–Corasick automaton over the reversed values: run over a text from its end, it gives the
 * longest value that starts at each position, in one pass whatever the number of values and however
 * much they look alike. Comparing each value at each position instead lets a server that planted a
 * few hundred long tokens sharing a prefix make every later read take minutes.
 *
 * `search` raises `longest[i]` to the length of the longest value starting at `i`.
 */
const buildMatcher = (values: string[]) => {
  let total = 0;
  for (const value of values) total += value.length;
  // Node 0 is the root. Transitions live in one map, keyed by node and character.
  const edges = new Map<number, number>();
  const edgeKey = (node: number, code: number) => node * 65536 + code;
  const parent = new Int32Array(total + 1);
  const code = new Uint16Array(total + 1);
  const depth = new Int32Array(total + 1);
  const fail = new Int32Array(total + 1);
  const longestHere = new Int32Array(total + 1);
  let count = 1;
  let maxDepth = 0;
  for (const value of values) {
    let node = 0;
    for (let index = value.length - 1; index >= 0; index -= 1) {
      const key = edgeKey(node, value.charCodeAt(index));
      let child = edges.get(key);
      if (child === undefined) {
        child = count;
        count += 1;
        parent[child] = node;
        code[child] = value.charCodeAt(index);
        depth[child] = depth[node] + 1;
        maxDepth = Math.max(maxDepth, depth[child]);
        edges.set(key, child);
      }
      node = child;
    }
    longestHere[node] = value.length;
  }
  // Shallowest nodes first, so that the node a failure link points to is always done already.
  const startOfDepth = new Int32Array(maxDepth + 2);
  for (let node = 1; node < count; node += 1) startOfDepth[depth[node] + 1] += 1;
  for (let level = 1; level < startOfDepth.length; level += 1) startOfDepth[level] += startOfDepth[level - 1];
  const order = new Int32Array(count - 1);
  for (let node = 1; node < count; node += 1) {
    order[startOfDepth[depth[node]]] = node;
    startOfDepth[depth[node]] += 1;
  }
  for (const node of order) {
    if (parent[node] !== 0) {
      let fallback = fail[parent[node]];
      let target = edges.get(edgeKey(fallback, code[node]));
      while (target === undefined && fallback !== 0) {
        fallback = fail[fallback];
        target = edges.get(edgeKey(fallback, code[node]));
      }
      fail[node] = target ?? 0;
    }
    // The longest value this node's string ends with: its own, or the one its failure link knows.
    if (!longestHere[node]) longestHere[node] = longestHere[fail[node]];
  }
  return (text: string, longest: Int32Array) => {
    let node = 0;
    for (let index = text.length - 1; index >= 0; index -= 1) {
      const character = text.charCodeAt(index);
      let next = edges.get(edgeKey(node, character));
      while (next === undefined && node !== 0) {
        node = fail[node];
        next = edges.get(edgeKey(node, character));
      }
      node = next ?? 0;
      if (longestHere[node] > longest[index]) longest[index] = longestHere[node];
    }
  };
};

// Values are added in batches, each with its own automaton; two batches of the same size are merged,
// like the digits of a binary counter. Every value is rebuilt only a logarithmic number of times, and
// a search runs a logarithmic number of automata. The values of the batch being filled are found with
// indexOf, which is linear too.
const BATCH_SIZE = 64;
// A value longer than this is still hidden where its name says it is a secret, not anywhere else.
const MAX_INDEXED_LENGTH = 4096;
// The automata take about 60 bytes per character: the index stops growing past this many characters.
const MAX_INDEXED_TOTAL = 1_000_000;

const createValueIndex = () => {
  let batches: Array<{ values: string[]; search: ReturnType<typeof buildMatcher> }> = [];
  let pending: string[] = [];
  let indexed = 0;

  return {
    add: (value: string) => {
      if (value.length > MAX_INDEXED_LENGTH || indexed + value.length > MAX_INDEXED_TOTAL) return;
      indexed += value.length;
      pending.push(value);
      if (pending.length < BATCH_SIZE) return;
      let values = pending;
      pending = [];
      while (batches.length && batches[batches.length - 1].values.length <= values.length) {
        values = batches.pop()!.values.concat(values);
      }
      batches.push({ values, search: buildMatcher(values) });
    },
    get empty() {
      return !batches.length && !pending.length;
    },
    /** The length of the longest known value starting at each position of the text (0: none). */
    longestAt: (text: string) => {
      const longest = new Int32Array(text.length);
      for (const batch of batches) batch.search(text, longest);
      for (const value of pending) {
        for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
          if (value.length > longest[at]) longest[at] = value.length;
        }
      }
      return longest;
    },
    clear: () => {
      batches = [];
      pending = [];
      indexed = 0;
    },
  };
};

export interface SecretVault {
  /** The placeholder standing for this value: the same one every time. */
  placeholderFor: (value: string) => string;
  /**
   * Puts values back in place of their placeholders. `encode` adapts a value to where it lands
   * (a URL, a JSON string). `unknown` lists placeholders that stand for nothing (any more).
   */
  resolve: (text: string, encode?: (value: string) => string) => { text: string; unknown: string[] };
  /** Replaces known, distinctive secret values found anywhere in the text. */
  scrub: (text: string, onHit?: (value: string) => void) => string;
  /** Forgets every value. Numbers are not reused, so an old placeholder never comes to mean something else. */
  forget: () => void;
  readonly size: number;
}

export const createSecretVault = (): SecretVault => {
  const idByValue = new Map<string, number>();
  const valueById = new Map<number, string>();
  let lastId = 0;
  // The distinctive values, to hide them wherever else they turn up.
  const distinctive = createValueIndex();

  const placeholderFor = (value: string) => {
    let id = idByValue.get(value);
    if (id === undefined) {
      id = lastId += 1;
      idByValue.set(value, id);
      valueById.set(id, value);
      if (isDistinctive(value)) distinctive.add(value);
    }
    return `{{secret:${id}}}`;
  };

  return {
    placeholderFor,
    resolve: (text, encode = (value) => value) => {
      const unknown: string[] = [];
      const resolved = text.replace(PLACEHOLDER, (match, id) => {
        const value = valueById.get(Number(id));
        if (value === undefined) {
          if (!unknown.includes(match)) unknown.push(match);
          return match;
        }
        return encode(value);
      });
      return { text: resolved, unknown };
    },
    scrub: (text, onHit) => {
      // Distinctive values are 16 characters or more.
      if (distinctive.empty || text.length < 16) return text;
      const longest = distinctive.longestAt(text);
      let out = '';
      let copied = 0;
      // Left to right, the longest value at each position; what it covers is not looked at again.
      for (let position = 0; position < text.length; position += 1) {
        if (!longest[position]) continue;
        const value = text.slice(position, position + longest[position]);
        out += text.slice(copied, position) + placeholderFor(value);
        onHit?.(value);
        position += value.length - 1;
        copied = position + 1;
      }
      return copied ? out + text.slice(copied) : text;
    },
    forget: () => {
      idByValue.clear();
      valueById.clear();
      distinctive.clear();
    },
    get size() {
      return idByValue.size;
    },
  };
};

/** The vault of the running app. */
export const secretVault = createSecretVault();

// ---------------------------------------------------------------------------
// Which names hold secrets

/** How strongly a name suggests that its value is a secret. */
export type Sensitivity = 'none' | 'weak' | 'soft' | 'strict';

const TIERS: Sensitivity[] = ['none', 'weak', 'soft', 'strict'];

// Tested against the name with its separators removed ("client_secret" -> "clientsecret").
const STRICT_PARTS = ['password', 'passwd', 'passphrase', 'secret', 'privatekey'];
const STRICT_WORDS = new Set(['pwd', 'pass', 'otp', 'cvv', 'cvc']);
const SOFT_PARTS = [
  'token',
  'apikey',
  'accesskey',
  'authorization',
  'credential',
  'signature',
  'sessionid',
  'sessid',
  'jwt',
  'bearer',
  'csrf',
  'xsrf',
  'assertion',
  'samlresponse',
  'samlrequest',
];
const SOFT_WORDS = new Set(['auth', 'session', 'sess', 'sid', 'sig']);
// Too common to trust on their own: only values that look generated are taken.
const WEAK_WORDS = new Set(['key', 'code', 'ticket']);

// A name ending in one of these describes the secret rather than holding it ("token_type", "password_hint").
const DESCRIPTOR_WORDS = new Set([
  'type', 'types', 'kind', 'expires', 'expire', 'expiry', 'expiration', 'exp', 'ttl', 'lifetime', 'age', 'length',
  'len', 'size', 'count', 'hint', 'policy', 'strength', 'min', 'max', 'required', 'enabled', 'disabled', 'supported',
  'url', 'uri', 'endpoint', 'path', 'name', 'names', 'label', 'title', 'description', 'placeholder', 'field',
  'fields', 'param', 'header', 'format', 'alg', 'algorithm', 'method', 'mode', 'version', 'status', 'scope',
  'scopes', 'error', 'message', 'in', 'at', 'time', 'date', 'timestamp', 'valid', 'invalid', 'exists', 'present',
  'set', 'changed', 'updated', 'created', 'strategy', 'provider', 'issuer', 'prefix', 'suffix', 'location', 'rules',
  'regex', 'pattern',
]);
// A name starting with one of these is a flag or a public value ("has_password", "public_key").
const FLAG_WORDS = new Set(['is', 'has', 'show', 'hide', 'require', 'requires', 'allow', 'allows', 'enable', 'use', 'with', 'no', 'public']);

const splitWords = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

export const nameSensitivity = (name: string): Sensitivity => {
  const words = splitWords(name);
  if (!words.length) return 'none';
  const last = words[words.length - 1];
  if (FLAG_WORDS.has(words[0]) || DESCRIPTOR_WORDS.has(last)) return 'none';
  const compact = words.join('');
  let tier = 0;
  if (STRICT_PARTS.some((part) => compact.includes(part)) || words.some((word) => STRICT_WORDS.has(word))) tier = 3;
  else if (SOFT_PARTS.some((part) => compact.includes(part)) || words.some((word) => SOFT_WORDS.has(word))) tier = 2;
  else if (words.some((word) => WEAK_WORDS.has(word))) tier = 1;
  // "session_id" is still a secret, "key_id" is not: an id is one step less likely to be one.
  if (last === 'id' && words.length > 1) tier = Math.max(0, tier - 1);
  return TIERS[tier];
};

const NOT_A_VALUE = new Set(['true', 'false', 'null', 'undefined', 'none']);

/** Whether a value under a name of that sensitivity is taken for a secret. */
const qualifies = (sensitivity: Sensitivity, value: string) => {
  if (!value || WHOLE_PLACEHOLDER.test(value) || NOT_A_VALUE.has(value.toLowerCase())) return false;
  switch (sensitivity) {
    case 'strict':
      return true;
    case 'soft':
      // A token has digits or capitals; "same-origin", "required" and "anonymous" are settings.
      return value.length >= 8 && !/\s/.test(value) && /[0-9A-Z]/.test(value);
    case 'weak':
      return looksGenerated(value);
    default:
      return false;
  }
};

// ---------------------------------------------------------------------------
// Headers

// Any value in these is a credential, whatever it looks like.
const CREDENTIAL_HEADERS = new Set(['x-api-key', 'api-key', 'apikey', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token', 'x-amz-security-token']);
// Named like credentials, but nonces, challenges and policies.
const BENIGN_HEADERS = new Set([
  'sec-websocket-key',
  'sec-websocket-accept',
  'idempotency-key',
  'x-idempotency-key',
  'www-authenticate',
  'proxy-authenticate',
  'x-amz-content-sha256',
  'content-security-policy',
  'content-security-policy-report-only',
]);
const URL_HEADERS = new Set(['location', 'referer', 'referrer', 'content-location']);

/** A cookie value is hidden unless it is too short to be a credential: session cookies have no naming convention. */
const MIN_COOKIE_SECRET = 8;

// ---------------------------------------------------------------------------
// Text patterns

// Every pattern here reads whole bodies sent by any server: none may go over the same stretch of text
// more than a bounded number of times, or a crafted body of a few hundred kilobytes takes minutes.
// So a pattern starts only where a run of its characters starts ((?<!…)), and stops at the next
// delimiter that could begin another match ([^<>], the next "-----").
const TOKEN_PATTERNS: RegExp[] = [
  // JSON Web Tokens, signature included (it may be empty).
  /(?<![\w-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----[^-]*(?:-(?!----)[^-]*)*-----END (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/g,
  // The token formats the security findings look for (their private-key pattern only finds the first line).
  ...SECRET_PATTERNS.filter(({ name }) => name !== 'Private key').map(({ pattern }) => new RegExp(pattern.source, 'g')),
];
const SCHEME_CREDENTIALS = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{16,})/gi;
const URL_PASSWORD = /(?<![\w+.-])([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s/@]+)(@)/gi;

const JSON_PAIR = /"((?:[^"\\\n]|\\.){1,80})"(\s*:\s*)(?:"((?:[^"\\]|\\.)*)("|$)|(-?\d[\d.eE+-]*)\b)/g;
// name = "literal" in scripts and config files: the pattern of the hardcoded-credential finding.
const ASSIGNMENT = new RegExp(HARDCODED_CREDENTIAL.source, 'gi');
// A part has a few header lines (type, encoding) before the blank line: reading on to the end of the
// body for every Content-Disposition line would take a time that grows with the square of its size.
const MULTIPART_FIELD = /(content-disposition:[ \t]*form-data;[ \t]*name="([^"\r\n]*)"[ \t]*\r?\n(?:[^\r\n]+\r?\n){0,8}\r?\n)([^\r\n]+)/gi;
const XML_ELEMENT = /<((?:[\w.-]+:)?([\w.-]+))(\s[^<>]*)?>([^<>]{1,4096})<\/\1>/g;
const HTML_FIELD = /<(input|meta)\b[^<>]*>/gi;
const FORM_BODY = /^[^=&\s]+=[^&\s]*(?:&[^=&\s]+=[^&\s]*)*$/;

const attribute = (tag: string, name: string) => {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  if (!match) return null;
  const value = match[1] ?? match[2] ?? match[3] ?? '';
  return { value, start: match.index + match[0].length - value.length - (match[3] === undefined ? 1 : 0) };
};

const decodeFormValue = (raw: string) => {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw;
  }
};

const unescapeJson = (raw: string) => {
  if (!raw.includes('\\')) return raw;
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
};

const escapeJson = (value: string) => JSON.stringify(value).slice(1, -1);

// ---------------------------------------------------------------------------
// The redactor

export interface Redactor {
  /** The distinct secret values hidden so far. */
  readonly values: ReadonlySet<string>;
  headers: (headers: HeaderMap | undefined) => HeaderMap;
  url: (url: string) => string;
  /** A query string, with or without its leading "?". */
  query: (query: string) => string;
  body: (text: string | null | undefined, contentType?: string) => string;
  /** Free text: token formats and values already known to be secrets. */
  text: (text: string) => string;
  /** A copy of the entry that is safe to show. */
  entry: (entry: ProxyEntry) => ProxyEntry;
  /** The evidence line of a finding, which shows the first and last characters of the secrets it is about. */
  evidence: (text: string) => string;
}

/**
 * `namesOnly` skips everything that reads through text (token formats, known values, bodies): enough
 * to learn the credentials of an entry from its headers and URL, at a fraction of the cost.
 */
export const createRedactor = (vault: SecretVault, options: { namesOnly?: boolean } = {}): Redactor => {
  const values = new Set<string>();

  const hide = (value: string) => {
    if (!value || WHOLE_PLACEHOLDER.test(value)) return value;
    values.add(value);
    return vault.placeholderFor(value);
  };

  const text = (input: string) => {
    if (options.namesOnly || !input || input.length < 8) return input;
    let out = input;
    for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, (match) => hide(match));
    // "Basic configuration" is prose: only what looks generated is taken for credentials.
    out = out.replace(SCHEME_CREDENTIALS, (match, scheme, space, value) =>
      isDistinctive(value) ? `${scheme}${space}${hide(value)}` : match,
    );
    out = out.replace(URL_PASSWORD, (_match, before, password, at) => `${before}${hide(decodeFormValue(password))}${at}`);
    return vault.scrub(out, (value) => values.add(value));
  };

  /** "Bearer abc" keeps its scheme: what kind of credential it is says a lot and reveals nothing. */
  const credentials = (value: string) => {
    const match = /^([A-Za-z][\w-]*)(\s+)(\S[\s\S]*)$/.exec(value.trim());
    return match ? `${match[1]}${match[2]}${hide(match[3])}` : hide(value.trim());
  };

  const cookieValue = (name: string, value: string) =>
    value.length >= MIN_COOKIE_SECRET || qualifies(nameSensitivity(name), value) ? hide(value) : value;

  const cookies = (value: string) =>
    value
      .split(';')
      .map((part) => {
        const equals = part.indexOf('=');
        if (equals < 0) return part;
        return `${part.slice(0, equals)}=${cookieValue(part.slice(0, equals).trim(), part.slice(equals + 1).trim())}`;
      })
      .join(';');

  /** Only the value is hidden: the attributes are what a security review needs. */
  const setCookie = (value: string) =>
    value
      .split('\n')
      .map((line) => {
        const semicolon = line.indexOf(';');
        const pair = semicolon < 0 ? line : line.slice(0, semicolon);
        const equals = pair.indexOf('=');
        if (equals < 0) return line;
        const hidden = cookieValue(pair.slice(0, equals).trim(), pair.slice(equals + 1).trim());
        return `${pair.slice(0, equals)}=${hidden}${semicolon < 0 ? '' : line.slice(semicolon)}`;
      })
      .join('\n');

  /** A value with a name, wherever the pair comes from: a query string, a form, JSON, XML. */
  const named = (name: string, value: string): string => {
    const compact = splitWords(name).join('');
    if (compact === 'cookie') return cookies(value);
    if (compact === 'setcookie') return setCookie(value);
    if (compact.endsWith('authorization')) return value ? credentials(value) : value;
    return qualifies(nameSensitivity(name), value) ? hide(value) : value;
  };

  const params = (input: string) =>
    input
      .split('&')
      .map((pair) => {
        const equals = pair.indexOf('=');
        if (equals < 0 || equals === pair.length - 1) return pair;
        const value = decodeFormValue(pair.slice(equals + 1));
        const shown = named(decodeFormValue(pair.slice(0, equals)), value);
        return shown === value ? pair : `${pair.slice(0, equals)}=${shown}`;
      })
      .join('&');

  const query = (input: string) => (input.startsWith('?') ? `?${text(params(input.slice(1)))}` : text(params(input)));

  const url = (input: string) => {
    if (!input) return input;
    const hashAt = input.indexOf('#');
    const fragment = hashAt < 0 ? null : input.slice(hashAt + 1);
    const beforeFragment = hashAt < 0 ? input : input.slice(0, hashAt);
    const queryAt = beforeFragment.indexOf('?');
    const search = queryAt < 0 ? null : beforeFragment.slice(queryAt + 1);
    const base = queryAt < 0 ? beforeFragment : beforeFragment.slice(0, queryAt);
    // The password of scheme://user:password@host is a credential even when nothing else reads text.
    const safeBase = base.replace(URL_PASSWORD, (_match, before, password, at) => `${before}${hide(decodeFormValue(password))}${at}`);
    return text(
      safeBase +
        (search === null ? '' : `?${params(search)}`) +
        // OAuth implicit flows put tokens in the fragment.
        (fragment === null ? '' : `#${fragment.includes('=') ? params(fragment) : fragment}`),
    );
  };

  const header = (name: string, value: string) => {
    const lower = name.toLowerCase();
    if (!value) return value;
    if (lower === 'cookie') return text(cookies(value));
    if (lower === 'set-cookie') return text(setCookie(value));
    // Also the copies that gateways and SDKs add: X-Authorization, X-Forwarded-Authorization…
    if (lower.endsWith('authorization')) return credentials(value);
    if (URL_HEADERS.has(lower)) return url(value);
    if (BENIGN_HEADERS.has(lower) || lower.startsWith('access-control-')) return text(value);
    if (CREDENTIAL_HEADERS.has(lower)) return hide(value);
    return qualifies(nameSensitivity(lower), value) ? hide(value) : text(value);
  };

  const headers = (map: HeaderMap | undefined) => {
    const out: HeaderMap = {};
    for (const [name, value] of Object.entries(map || {})) {
      if (Array.isArray(value)) out[name] = value.map((item) => header(name, String(item ?? '')));
      else out[name] = value === undefined || value === null ? value : header(name, String(value));
    }
    return out;
  };

  const jsonPairs = (input: string) =>
    input.replace(JSON_PAIR, (match, rawKey: string, separator: string, rawValue: string | undefined, closing: string | undefined, number: string | undefined) => {
      const key = unescapeJson(rawKey);
      if (rawValue === undefined) {
        // Only what is unmistakably a secret is taken as a number (a one-time code, a PIN-like password).
        return nameSensitivity(key) === 'strict' ? `"${rawKey}"${separator}"${hide(String(number))}"` : match;
      }
      const value = unescapeJson(rawValue);
      const shown = named(key, value);
      return shown === value ? match : `"${rawKey}"${separator}"${escapeJson(shown)}${closing}`;
    });

  const assignments = (input: string) =>
    input.replace(ASSIGNMENT, (match, _name: string, value: string) =>
      WHOLE_PLACEHOLDER.test(value) ? match : `${match.slice(0, match.length - value.length - 1)}${hide(value)}${match.slice(-1)}`,
    );

  const multipart = (input: string) =>
    input.replace(MULTIPART_FIELD, (match, head: string, name: string, value: string) => {
      if (/filename=/i.test(head)) return match;
      const shown = named(name, value);
      return shown === value ? match : `${head}${shown}`;
    });

  const xmlElements = (input: string) =>
    input.replace(XML_ELEMENT, (match, tag: string, localName: string, attributes: string | undefined, content: string) => {
      const value = content.trim();
      const shown = named(localName, value);
      return shown === value ? match : `<${tag}${attributes || ''}>${shown}</${tag}>`;
    });

  /** Hidden form fields and meta tags are where pages carry their CSRF tokens. */
  const htmlFields = (input: string) =>
    input.replace(HTML_FIELD, (tag, kind: string) => {
      const name = attribute(tag, 'name');
      const value = attribute(tag, kind.toLowerCase() === 'meta' ? 'content' : 'value');
      if (!name || !value || !value.value) return tag;
      const shown = named(name.value, value.value);
      return shown === value.value ? tag : `${tag.slice(0, value.start)}${shown}${tag.slice(value.start + value.value.length)}`;
    });

  const body = (input: string | null | undefined, contentType = '') => {
    if (!input) return input ?? '';
    if (options.namesOnly) return input;
    const type = contentType.toLowerCase();
    let out = input;
    if (type.includes('x-www-form-urlencoded') || (!type && FORM_BODY.test(out))) out = params(out);
    else if (type.includes('multipart/form-data')) out = multipart(out);
    if (type.includes('html')) out = htmlFields(out);
    else if (/xml|soap/.test(type)) out = xmlElements(out);
    // Whatever the type: JSON also travels inside pages, scripts and event streams.
    out = jsonPairs(out);
    out = assignments(out);
    return text(out);
  };

  const entry = (source: ProxyEntry): ProxyEntry => {
    const requestType = getHeaderValue(source.requestHeaders, 'content-type');
    const responseType = getHeaderValue(source.responseHeaders, 'content-type');
    return {
      ...source,
      url: source.url ? url(source.url) : source.url,
      referrer: source.referrer ? url(source.referrer) : source.referrer,
      path: text(source.path || ''),
      query: source.query ? query(source.query) : source.query,
      requestHeaders: headers(source.requestHeaders),
      responseHeaders: headers(source.responseHeaders),
      // With a decoded body, the raw one is compressed bytes: nothing readable to hide in it.
      requestBody: source.requestDecodedBody ? source.requestBody : body(source.requestBody, requestType),
      responseBody: source.responseDecodedBody ? source.responseBody : body(source.responseBody, responseType),
      requestDecodedBody: source.requestDecodedBody ? body(source.requestDecodedBody, requestType) : source.requestDecodedBody,
      responseDecodedBody: source.responseDecodedBody ? body(source.responseDecodedBody, responseType) : source.responseDecodedBody,
      error: source.error ? text(source.error) : source.error,
      webSocketMessages: source.webSocketMessages?.map((message) =>
        message.isBinary ? message : { ...message, content: body(message.content) },
      ),
    };
  };

  const evidence = (input: string) => {
    let out = input;
    // Findings print "abcdef…wxyz" for a secret: enough to recognise it on screen, too much to hand out.
    for (const value of values) {
      const mask = partialMask(value);
      if (out.includes(mask)) out = out.split(mask).join(vault.placeholderFor(value));
    }
    return text(out);
  };

  return { values, headers, url, query, body, text, entry, evidence };
};

// ---------------------------------------------------------------------------
// Learning the credentials of the whole capture

const learned = new WeakSet<ProxyEntry>();

/**
 * Registers the credentials every captured entry carries in its headers and URL, so that a value
 * is hidden wherever it shows up, including in an entry displayed before the one that proves it is
 * a secret. Cheap, and each entry is read once.
 */
export const learnSecrets = (entries: ProxyEntry[], vault: SecretVault) => {
  const reader = createRedactor(vault, { namesOnly: true });
  // Stored newest first: reading oldest first numbers the secrets in the order they appeared.
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (learned.has(entry)) continue;
    learned.add(entry);
    reader.headers(entry.requestHeaders);
    reader.headers(entry.responseHeaders);
    if (entry.query) reader.query(entry.query);
  }
};
