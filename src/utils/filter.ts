import type { ProxyEntry } from '../types';
import { isFailed, isPending } from './capture';
import { getHeaderValue, headersToText } from './http';
import { CHECKS, findingMatches, getEntryFindings, isSeverity, severityRank } from './findings';

/**
 * Traffic filter syntax (space-separated terms, all must match):
 *   text               free text across method, URL, status, headers and WebSocket payloads
 *   "two words"        quoted free text
 *   method:POST        HTTP method (WS for WebSockets)
 *   status:404         exact status; also 4xx, >=400, <300, etc.
 *   host:*.example.com host, `*` wildcard; without a wildcard it is a substring match
 *   path:/api          path + query, same wildcard rules as host
 *   type:json          response content-type substring
 *   finding:cors       entries with a security finding (check id or category; finding:any for all)
 *   severity:medium    entries with a finding of at least this severity (high, medium, low, info)
 *   state:failed       no response from the server: aborted, closed by a rule, server unreachable,
 *                      or TLS refused by the client; also state:pending and state:complete
 *   -term              negates any of the above, e.g. -host:gstatic.com
 */

export type FilterField = 'method' | 'status' | 'host' | 'path' | 'type' | 'finding' | 'severity' | 'state';

export interface FilterTerm {
  field: FilterField | null;
  value: string;
  negate: boolean;
}

const FIELD_ALIASES: Record<string, FilterField> = {
  method: 'method',
  m: 'method',
  status: 'status',
  s: 'status',
  code: 'status',
  host: 'host',
  domain: 'host',
  h: 'host',
  path: 'path',
  url: 'path',
  p: 'path',
  type: 'type',
  mime: 'type',
  t: 'type',
  finding: 'finding',
  f: 'finding',
  severity: 'severity',
  sev: 'severity',
  state: 'state',
  is: 'state',
};

const WHITESPACE = /\s/;
const WORD = /\w/;

/**
 * Splits a filter into terms. A term ends at the next whitespace, unless its value is quoted:
 * `"two words"` or `field:"two words"` (the quotes are dropped).
 *
 * Read one character at a time, not with one regular expression: the time taken grows with the
 * length of the filter and with nothing else.
 */
const tokenize = (input: string) => {
  const tokens: string[] = [];
  let index = 0;
  while (index < input.length) {
    if (WHITESPACE.test(input[index])) {
      index += 1;
      continue;
    }
    // A quote opens a quoted value only at the start of a term, or right after `field:` or `-field:`.
    let quote = index;
    if (input[quote] === '-') quote += 1;
    const nameStart = quote;
    while (quote < input.length && WORD.test(input[quote])) quote += 1;
    quote = quote > nameStart && input[quote] === ':' ? quote + 1 : index;
    const closing = input[quote] === '"' ? input.indexOf('"', quote + 1) : -1;
    if (closing !== -1) {
      tokens.push(input.slice(index, quote) + input.slice(quote + 1, closing));
      index = closing + 1;
      continue;
    }
    // Not quoted, or the quote is never closed: the term is what comes before the next whitespace.
    let end = index;
    while (end < input.length && !WHITESPACE.test(input[end])) end += 1;
    tokens.push(input.slice(index, end));
    index = end;
  }
  return tokens;
};

export const parseFilter = (input: string): FilterTerm[] =>
  tokenize(input.trim())
    .map((token) => {
      let negate = false;
      let rest = token;
      if (rest.startsWith('-') && rest.length > 1) {
        negate = true;
        rest = rest.slice(1);
      }
      const colon = rest.indexOf(':');
      if (colon > 0) {
        const field = FIELD_ALIASES[rest.slice(0, colon).toLowerCase()];
        if (field) {
          return { field, value: rest.slice(colon + 1), negate };
        }
      }
      return { field: null, value: rest, negate };
    })
    .filter((term) => term.value.length > 0);

/**
 * Whether `pattern`, which has at least one `*`, covers the whole of `actual`: `*` stands for any run
 * of characters, the rest must be there as written, case ignored.
 *
 * Each piece between two `*` is looked up once, left to right. The pattern used to be turned into a
 * regular expression, which took minutes to say no to `*a*a*a*a*b` on a few hundred characters.
 */
const matchWildcard = (actual: string, pattern: string) => {
  const text = actual.toLowerCase();
  const pieces = pattern.toLowerCase().split('*');
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  // Where the last piece starts: the pieces before it must fit before that point.
  const end = text.length - last.length;
  if (end < first.length || !text.startsWith(first) || !text.endsWith(last)) return false;
  let from = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const at = text.indexOf(piece, from);
    if (at === -1 || at + piece.length > end) return false;
    from = at + piece.length;
  }
  return true;
};

const matchText = (actual: string, pattern: string) => {
  if (pattern.includes('*')) return matchWildcard(actual, pattern);
  return actual.toLowerCase().includes(pattern.toLowerCase());
};

const matchStatus = (status: number | undefined | null, pattern: string) => {
  const value = pattern.toLowerCase();
  const range = /^([1-5])xx$/.exec(value);
  if (range) {
    if (typeof status !== 'number') return false;
    return Math.floor(status / 100) === Number(range[1]);
  }
  const comparison = /^(>=|<=|>|<)(\d+)$/.exec(value);
  if (comparison) {
    if (typeof status !== 'number') return false;
    const target = Number(comparison[2]);
    switch (comparison[1]) {
      case '>=':
        return status >= target;
      case '<=':
        return status <= target;
      case '>':
        return status > target;
      default:
        return status < target;
    }
  }
  if (value === 'none' || value === 'pending' || value === '-') return typeof status !== 'number';
  return String(status ?? '') === value;
};

// Entries are replaced (new object) whenever they change, so a WeakMap cache stays correct.
const haystackCache = new WeakMap<ProxyEntry, string>();

const getHaystack = (entry: ProxyEntry) => {
  let haystack = haystackCache.get(entry);
  if (haystack !== undefined) return haystack;
  const webSocketPayload = (entry.webSocketMessages || []).map((message) => message.content).join(' ');
  haystack = [
    entry.kind,
    entry.method,
    entry.host,
    entry.path,
    entry.query,
    String(entry.status ?? ''),
    entry.webSocketState,
    String(entry.webSocketCloseCode ?? ''),
    entry.webSocketCloseReason,
    entry.state,
    entry.failure,
    entry.error,
    webSocketPayload,
    headersToText(entry.requestHeaders),
    headersToText(entry.responseHeaders),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  haystackCache.set(entry, haystack);
  return haystack;
};

const matchTerm = (entry: ProxyEntry, term: FilterTerm) => {
  switch (term.field) {
    case 'method': {
      const method = entry.kind === 'websocket' ? 'WS' : entry.method || '';
      return method.toLowerCase() === term.value.toLowerCase();
    }
    case 'status':
      return matchStatus(entry.status, term.value);
    case 'host':
      return matchText(entry.host || '', term.value);
    case 'path':
      return matchText(`${entry.path || ''}${entry.query || ''}`, term.value);
    case 'type':
      return matchText(getHeaderValue(entry.responseHeaders, 'content-type'), term.value);
    case 'finding':
      return getEntryFindings(entry).some((finding) => findingMatches(finding, term.value));
    case 'severity': {
      const value = term.value.toLowerCase();
      if (!isSeverity(value)) return false;
      const minimum = severityRank(value);
      return getEntryFindings(entry).some((finding) => severityRank(CHECKS[finding.checkId].severity) >= minimum);
    }
    case 'state':
      switch (term.value.toLowerCase()) {
        case 'pending':
          return isPending(entry);
        case 'failed':
        case 'error':
          return isFailed(entry);
        case 'complete':
        case 'completed':
        case 'done':
        case 'ok':
          return !isPending(entry) && !isFailed(entry);
        default:
          return false;
      }
    default:
      return getHaystack(entry).includes(term.value.toLowerCase());
  }
};

export const matchesFilter = (entry: ProxyEntry, terms: FilterTerm[]) =>
  terms.every((term) => matchTerm(entry, term) !== term.negate);

const STATIC_EXTENSIONS =
  /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|css|js|mjs|map|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg)$/i;
const STATIC_TYPES = /^(image|font|audio|video)\/|text\/css|javascript/i;

/** Images, fonts, stylesheets, scripts and media: the noise you usually want to hide. */
export const isStaticAsset = (entry: ProxyEntry) => {
  if (entry.kind === 'websocket') return false;
  if (STATIC_EXTENSIONS.test(entry.path || '')) return true;
  return STATIC_TYPES.test(getHeaderValue(entry.responseHeaders, 'content-type'));
};
