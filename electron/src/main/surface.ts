/**
 * The attack surface of what was captured: every endpoint, the inputs it takes and what is already
 * known about it, in one table. It answers "where should I look?" without opening a single request.
 *
 * No Electron imports.
 */
import type { ProxyEntry } from './types';
import type { ProxyEntry as UiProxyEntry } from '../../../src/types';
import { isStaticAsset } from '../../../src/utils/filter';
import { CHECKS, getEntryFindings, pathTemplate, severityRank, type Severity } from '../../../src/utils/findings';
import { isHttpExchange } from '../../../src/utils/capture';
import { getHeaderValue } from './http';

const asUi = (entry: ProxyEntry) => entry as unknown as UiProxyEntry;

export type InputPlace = 'path' | 'query' | 'form' | 'json' | 'graphql';

/** One place where a request carries a value that the server reads. */
export interface InputPoint {
  in: InputPlace;
  /**
   * Query or form field name, JSON path (`user.address.zip`, `items[0]`), GraphQL argument name.
   * For a path: `{id}`, `{uuid}` or `{hex}`, the segment that names an object.
   */
  name: string;
  /** Which one, when the same name comes several times. */
  index: number;
  value: string;
}

const MAX_JSON_POINTS = 40;
const MAX_JSON_DEPTH = 6;

const requestBody = (entry: ProxyEntry) => entry.requestDecodedBody || entry.requestBody || '';

const formPairs = (text: string) => {
  try {
    return Array.from(new URLSearchParams(text).entries());
  } catch {
    return [];
  }
};

export const parseJsonBody = (entry: ProxyEntry): unknown => {
  const body = requestBody(entry);
  const type = getHeaderValue(entry.requestHeaders, 'content-type');
  if (!body || !(/json/i.test(type) || /^\s*[[{]/.test(body))) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

/** The leaves of a JSON value, as `[path, value]`; the path is a list of keys and indexes. */
export const jsonLeaves = (root: unknown) => {
  const leaves: Array<{ path: Array<string | number>; value: string | number | boolean | null }> = [];
  const walk = (value: unknown, path: Array<string | number>) => {
    if (leaves.length >= MAX_JSON_POINTS || path.length > MAX_JSON_DEPTH) return;
    if (Array.isArray(value)) {
      // Rows of a list are alike: the first two say what a row takes.
      value.slice(0, 2).forEach((item, index) => walk(item, [...path, index]));
    } else if (value && typeof value === 'object') {
      Object.entries(value).forEach(([key, item]) => walk(item, [...path, key]));
    } else if (path.length && (value === null || ['string', 'number', 'boolean'].includes(typeof value))) {
      leaves.push({ path, value: value as string | number | boolean | null });
    }
  };
  walk(root, []);
  return leaves;
};

export const jsonPathName = (path: Array<string | number>) =>
  path.map((part, index) => (typeof part === 'number' ? `[${part}]` : index ? `.${part}` : part)).join('');

/** String literals of a GraphQL document, with the argument each one is given to: `filter: "x"`. */
export const graphqlLiterals = (document: string) => {
  const literals: Array<{ name: string; value: string; start: number; end: number }> = [];
  for (let at = 0; at < document.length; at += 1) {
    const char = document[at];
    if (char === '#') {
      // A comment runs to the end of the line.
      const end = document.indexOf('\n', at);
      at = end === -1 ? document.length : end;
      continue;
    }
    if (char !== '"') continue;
    // Block strings (""" … """) are documentation, not arguments.
    if (document.startsWith('"""', at)) {
      const end = document.indexOf('"""', at + 3);
      at = end === -1 ? document.length : end + 2;
      continue;
    }
    let end = at + 1;
    while (end < document.length && document[end] !== '"' && document[end] !== '\n') end += document[end] === '\\' ? 2 : 1;
    if (document[end] !== '"') break;
    let before = at - 1;
    while (before >= 0 && /\s/.test(document[before])) before -= 1;
    let name = 'string';
    if (document[before] === ':') {
      let nameEnd = before - 1;
      while (nameEnd >= 0 && /\s/.test(document[nameEnd])) nameEnd -= 1;
      let nameStart = nameEnd;
      while (nameStart >= 0 && /\w/.test(document[nameStart])) nameStart -= 1;
      if (nameEnd > nameStart) name = document.slice(nameStart + 1, nameEnd + 1);
    }
    let value = document.slice(at + 1, end);
    try {
      value = JSON.parse(`"${value}"`);
    } catch {
      // Kept as written.
    }
    literals.push({ name, value, start: at, end: end + 1 });
    at = end;
  }
  return literals;
};

const isGraphqlDocument = (name: string, value: unknown): value is string =>
  name === 'query' && typeof value === 'string' && /^\s*(query|mutation|subscription|\{)/.test(value);

/** Where a request takes input: its query string, its form or JSON body, the literals of a GraphQL document. */
export const inputPoints = (entry: ProxyEntry): InputPoint[] => {
  const points: InputPoint[] = [];
  const counts = new Map<string, number>();
  const add = (place: InputPlace, name: string, value: string) => {
    const key = `${place} ${name}`;
    const index = counts.get(key) || 0;
    counts.set(key, index + 1);
    points.push({ in: place, name, index, value });
  };
  const segments = (entry.path || '').split('/');
  const template = pathTemplate(entry.path || '/').split('/');
  segments.forEach((segment, at) => {
    if (template[at] !== segment) add('path', template[at], segment);
  });
  for (const [name, value] of formPairs((entry.query || '').replace(/^\?/, ''))) add('query', name, value);
  const body = requestBody(entry);
  if (!body) return points;
  const type = getHeaderValue(entry.requestHeaders, 'content-type').toLowerCase();
  if (type.includes('x-www-form-urlencoded')) {
    for (const [name, value] of formPairs(body)) add('form', name, value);
    return points;
  }
  const json = parseJsonBody(entry);
  if (json === undefined) return points;
  for (const leaf of jsonLeaves(json)) {
    const name = jsonPathName(leaf.path);
    if (isGraphqlDocument(name, leaf.value)) {
      for (const literal of graphqlLiterals(leaf.value)) add('graphql', literal.name, literal.value);
      continue;
    }
    add('json', name, leaf.value === null ? '' : String(leaf.value));
  }
  return points;
};

export type ValueKind = 'number' | 'boolean' | 'url' | 'path' | 'email' | 'json' | 'empty' | 'text';

export const valueKind = (value: string): ValueKind => {
  if (value === '') return 'empty';
  if (/^-?\d+(\.\d+)?$/.test(value)) return 'number';
  if (/^(true|false)$/i.test(value)) return 'boolean';
  if (/^(https?:)?\/\/\S+$/i.test(value)) return 'url';
  if (/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(value)) return 'email';
  if (/^[[{]/.test(value)) return 'json';
  if (/^\.{0,2}\/|^[\w.-]+\.(php|html?|txt|xml|json|ya?ml|log|ini|conf|pdf|png|jpe?g)$/i.test(value)) return 'path';
  return 'text';
};

export interface SurfaceParam {
  in: InputPlace;
  name: string;
  kind: ValueKind;
  /** A value seen, shortened. */
  example: string;
  /** Different values seen across the requests. */
  values: number;
  /** A value came back in the response. */
  reflected: boolean;
}

export interface SurfaceEndpoint {
  site: string;
  method: string;
  path: string;
  requests: number;
  statuses: number[];
  /** Response content type of the latest request. */
  type: string;
  /** 'yes': every request carried a cookie or an Authorization header; 'mixed': some did. */
  authenticated: 'yes' | 'no' | 'mixed';
  params: SurfaceParam[];
  severity: Severity | null;
  checks: string[];
  /** The latest request to this endpoint: what `hermes probe` takes. */
  entryId: string;
}

const siteOf = (entry: ProxyEntry) => {
  const host = (entry.host || '').toLowerCase();
  const port = /:(\d+)$/.exec(host)?.[1];
  const usual = /^(http|ws):?$/i.test(entry.protocol || '') ? '80' : '443';
  return !port || port === usual ? host.replace(/:\d+$/, '') : host;
};

const shorten = (value: string, max = 40) => {
  const clean = value.replace(/\s+/g, ' ');
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

const responseBody = (entry: ProxyEntry) => entry.responseDecodedBody || entry.responseBody || '';

/**
 * Endpoints of the given exchanges (newest first, as the app stores them), those with inputs and
 * findings first. Images, scripts and the like are left out unless asked for.
 */
export const buildSurface = (entries: ProxyEntry[], options: { includeStatic?: boolean } = {}): SurfaceEndpoint[] => {
  interface Building extends SurfaceEndpoint {
    seen: Map<string, { param: SurfaceParam; values: Set<string> }>;
    withAuth: number;
    mostInputs: number;
  }
  const endpoints = new Map<string, Building>();
  for (const entry of entries) {
    if (!isHttpExchange(asUi(entry)) || (!options.includeStatic && isStaticAsset(asUi(entry)))) continue;
    const site = siteOf(entry);
    const path = pathTemplate(entry.path || '/');
    const key = `${site} ${entry.method} ${path}`;
    let endpoint = endpoints.get(key);
    if (!endpoint) {
      endpoint = {
        site,
        method: entry.method,
        path,
        requests: 0,
        statuses: [],
        type: getHeaderValue(entry.responseHeaders, 'content-type').split(';')[0].trim(),
        authenticated: 'no',
        params: [],
        severity: null,
        checks: [],
        entryId: entry.id,
        seen: new Map(),
        withAuth: 0,
        mostInputs: 0,
      };
      endpoints.set(key, endpoint);
    }
    endpoint.requests += 1;
    // The request to probe: one the server accepted, with the most inputs. Going back in time, the
    // oldest of those is the one least likely to carry a test payload already.
    const findings = getEntryFindings(asUi(entry));
    // An answer that is already an error page (whatever its status says) is no reference to compare against.
    const failing = findings.some((finding) => finding.checkId === 'sql-error' || finding.checkId === 'stack-trace');
    const accepted = typeof entry.status === 'number' && entry.status < 400 && !failing;
    const points = inputPoints(entry);
    if (accepted && points.length >= endpoint.mostInputs) {
      endpoint.entryId = entry.id;
      endpoint.mostInputs = points.length;
    }
    if (typeof entry.status === 'number' && !endpoint.statuses.includes(entry.status)) endpoint.statuses.push(entry.status);
    if (getHeaderValue(entry.requestHeaders, 'authorization') || getHeaderValue(entry.requestHeaders, 'cookie')) endpoint.withAuth += 1;
    for (const finding of findings) {
      const check = CHECKS[finding.checkId];
      // What every page of a site has in common (headers, cookies) says nothing about this endpoint.
      if (check.category === 'headers' || check.category === 'cookies' || check.id === 'version-disclosure') continue;
      if (!endpoint.checks.includes(check.id)) endpoint.checks.push(check.id);
      if (!endpoint.severity || severityRank(check.severity) > severityRank(endpoint.severity)) endpoint.severity = check.severity;
    }
    const body = responseBody(entry);
    for (const point of points) {
      const id = `${point.in} ${point.name}`;
      let known = endpoint.seen.get(id);
      if (!known) {
        known = {
          param: { in: point.in, name: point.name, kind: valueKind(point.value), example: shorten(point.value), values: 0, reflected: false },
          values: new Set(),
        };
        endpoint.seen.set(id, known);
        endpoint.params.push(known.param);
      }
      known.values.add(point.value);
      if (accepted) {
        known.param.example = shorten(point.value);
        known.param.kind = valueKind(point.value);
      }
      if (point.value.length >= 4 && body.includes(point.value)) known.param.reflected = true;
    }
  }
  const list = Array.from(endpoints.values()).map(({ seen, withAuth, mostInputs: _mostInputs, ...endpoint }) => {
    for (const known of seen.values()) known.param.values = known.values.size;
    endpoint.authenticated = withAuth === 0 ? 'no' : withAuth === endpoint.requests ? 'yes' : 'mixed';
    endpoint.statuses.sort((a, b) => a - b);
    return endpoint as SurfaceEndpoint;
  });
  const rank = (endpoint: SurfaceEndpoint) => (endpoint.severity ? severityRank(endpoint.severity) + 1 : 0);
  return list.sort(
    (a, b) =>
      a.site.localeCompare(b.site) ||
      rank(b) - rank(a) ||
      Number(b.params.length > 0) - Number(a.params.length > 0) ||
      a.path.localeCompare(b.path) ||
      a.method.localeCompare(b.method),
  );
};
