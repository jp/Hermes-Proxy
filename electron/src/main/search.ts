/**
 * Finds which captured exchange carries a piece of text: the step from "the page shows 12.99" to
 * "GET /api/products returned it at $.items[3].price". No Electron imports.
 */
import type { ProxyEntry } from './types';
import { getBodyText } from './agent';
import { buildEntryUrl } from './entries';
import { getHeaderValue } from './http';

export interface TextMatch {
  entry: ProxyEntry;
  where: 'url' | 'request' | 'response';
  /** Where in a JSON body the text is, e.g. `$.items[3].price`. Empty when the body is not JSON. */
  paths: string[];
  /** Places not listed in `paths`. */
  morePaths: number;
  /** The text with what surrounds it, when the body is not JSON. */
  snippet: string;
}

const MAX_PATHS = 5;
const MAX_NODES = 200_000;
const SNIPPET_AROUND = 60;

const SIMPLE_KEY = /^[A-Za-z_$][\w$]*$/;

/** The paths of the JSON values that contain `needle` (lower case). */
export const findJsonPaths = (root: unknown, needle: string, max = MAX_PATHS) => {
  const paths: string[] = [];
  let more = 0;
  let visited = 0;
  const stack: Array<{ value: unknown; path: string }> = [{ value: root, path: '$' }];
  while (stack.length) {
    const { value, path } = stack.pop()!;
    visited += 1;
    if (visited > MAX_NODES) break;
    if (value !== null && typeof value === 'object') {
      const entries: Array<[string, unknown]> = Array.isArray(value)
        ? value.map((item, index) => [`${path}[${index}]`, item])
        : Object.entries(value).map(([key, item]) => [SIMPLE_KEY.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`, item]);
      // Pushed in reverse, so that they come out in document order.
      for (let index = entries.length - 1; index >= 0; index -= 1) stack.push({ value: entries[index][1], path: entries[index][0] });
      continue;
    }
    if (value === null || value === undefined) continue;
    if (!String(value).toLowerCase().includes(needle)) continue;
    if (paths.length < max) paths.push(path);
    else more += 1;
  }
  return { paths, more };
};

const snippetAround = (text: string, at: number, length: number) => {
  const start = Math.max(0, at - SNIPPET_AROUND);
  const end = Math.min(text.length, at + length + SNIPPET_AROUND);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`;
};

const looksLikeJson = (text: string, contentType: string) => /json/i.test(contentType) || /^\s*[[{]/.test(text);

const matchBody = (entry: ProxyEntry, side: 'request' | 'response', needle: string): TextMatch | null => {
  const text = getBodyText(entry, side);
  if (!text) return null;
  const at = text.toLowerCase().indexOf(needle);
  if (at === -1) return null;
  const headers = side === 'request' ? entry.requestHeaders : entry.responseHeaders;
  if (looksLikeJson(text, getHeaderValue(headers, 'content-type'))) {
    try {
      const { paths, more } = findJsonPaths(JSON.parse(text), needle);
      // The text can be in a key, or run across two values: then there is no path to give.
      if (paths.length) return { entry, where: side, paths, morePaths: more, snippet: '' };
    } catch {
      // Not JSON after all.
    }
  }
  return { entry, where: side, paths: [], morePaths: 0, snippet: snippetAround(text, at, needle.length) };
};

/**
 * Exchanges that carry `text` (case ignored), in the order given. A response that holds it comes
 * before the request or the address that does: the question is usually where a value came from.
 */
export const findText = (entries: ProxyEntry[], text: string, limit = 20): { matches: TextMatch[]; more: number } => {
  const needle = text.toLowerCase();
  const matches: TextMatch[] = [];
  let more = 0;
  if (!needle) return { matches, more };
  for (const entry of entries) {
    const found: TextMatch[] = [];
    const response = matchBody(entry, 'response', needle);
    if (response) found.push(response);
    const request = matchBody(entry, 'request', needle);
    if (request) found.push(request);
    const url = buildEntryUrl(entry);
    let address = url;
    try {
      address = decodeURIComponent(url);
    } catch {
      // Keep it as written.
    }
    const at = address.toLowerCase().indexOf(needle);
    if (at !== -1) found.push({ entry, where: 'url', paths: [], morePaths: 0, snippet: snippetAround(address, at, needle.length) });
    for (const match of found) {
      if (matches.length < limit) matches.push(match);
      else more += 1;
    }
  }
  return { matches, more };
};
