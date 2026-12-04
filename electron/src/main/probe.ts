/**
 * Active probing of one captured request: each input is sent again with a few payloads, and only
 * what answers differently from the original is reported. One call does what would otherwise be
 * dozens of hand-made requests, each read in full.
 *
 * The payloads only make the server show itself (an error, an evaluated sum, a system file): none
 * writes, deletes or keeps anything. They are still attack payloads: see scope.ts.
 *
 * No Electron imports: the caller provides how a request is sent.
 */
import type { ProxyEntry, RepeatRequestOverrides } from './types';
import type { ProxyEntry as UiProxyEntry } from '../../../src/types';
import { analyzeEntry, pathTemplate } from '../../../src/utils/findings';
import { buildEntryUrl } from './entries';
import { getHeaderValue } from './http';
import { graphqlLiterals, inputPoints, jsonLeaves, jsonPathName, parseJsonBody, valueKind, type InputPoint } from './surface';

export const PROBE_CHECKS = ['sqli', 'xss', 'traversal', 'redirect', 'eval', 'cmd', 'template'] as const;
export type ProbeCheck = (typeof PROBE_CHECKS)[number];

export type AnomalyKind =
  | 'sql-error'
  | 'sqli-boolean'
  | 'xss'
  | 'file-read'
  | 'open-redirect'
  | 'code-eval'
  | 'command-injection'
  | 'template-injection'
  | 'error';

const TITLES: Record<AnomalyKind, string> = {
  'sql-error': 'SQL error caused by a quote',
  'sqli-boolean': 'The answer follows a SQL condition (true and false differ)',
  xss: 'Markup comes back unescaped in HTML',
  'file-read': 'A system file was returned',
  'open-redirect': 'Redirects to an address given in the request',
  'code-eval': 'An expression was evaluated',
  'command-injection': 'A shell command was run',
  'template-injection': 'A template expression was evaluated',
  error: 'The server fails on this input',
};

export interface Anomaly {
  in: InputPoint['in'];
  name: string;
  kind: AnomalyKind;
  title: string;
  /** 'confirmed': the response shows it. 'likely': inferred from a difference between answers. */
  confidence: 'confirmed' | 'likely';
  /** The value the input was given. */
  payload: string;
  evidence: string;
  /** The exchange that shows it, to read or replay. */
  entryId: string;
}

export interface ProbeReport {
  target: { id: string; method: string; url: string };
  baseline: { status: number | null; size: number; stable: boolean };
  /** Inputs tried, as "query id". */
  tried: string[];
  /** Inputs left out because the request budget ran out. */
  skipped: string[];
  requests: number;
  anomalies: Anomaly[];
  notes: string[];
}

export interface ProbeOptions {
  /** Only these inputs, by name. */
  params?: string[];
  checks?: ProbeCheck[];
  maxRequests?: number;
  /** Asked before each request: true ends the probe there (the caller went away). */
  shouldStop?: () => boolean;
}

/** Sends the request with changes. Null when no answer came. */
export type ProbeSend = (overrides: RepeatRequestOverrides) => Promise<ProxyEntry | null>;

const DEFAULT_MAX_REQUESTS = 200;
/** The product of two primes: a number no page holds by chance. */
const SUM = '6007*7';
const SUM_RESULT = '42049';
const MARK = 'hx7';
const XSS_PAYLOAD = `${MARK}<i7>"'`;
const REDIRECT_TARGET = 'https://probe.hermes.invalid/x';
const TRAVERSALS = ['../../../../../../../../etc/passwd', '/etc/passwd'];
/** Findings that say an input broke something, when the original request did not have them. */
const TELLING = new Set(['sql-error', 'file-contents-disclosed', 'stack-trace', 'interactive-debugger', 'debug-mode']);

const REDIRECT_NAME = /redir|url|next|return|dest|goto|continue|target|callback|forward|link|site|back/i;
const FILE_NAME = /file|page|path|doc|template|include|dir|folder|view|load|read|name|lang/i;

const bodyOf = (entry: ProxyEntry) => entry.responseDecodedBody || entry.responseBody || '';
const requestBodyOf = (entry: ProxyEntry) => entry.requestDecodedBody || entry.requestBody || '';

interface Observation {
  entry: ProxyEntry;
  status: number | null;
  body: string;
  size: number;
  findings: Map<string, string>;
}

const observe = (entry: ProxyEntry): Observation => {
  const body = bodyOf(entry);
  const findings = new Map<string, string>();
  for (const finding of analyzeEntry(entry as unknown as UiProxyEntry)) {
    if (TELLING.has(finding.checkId) && !findings.has(finding.checkId)) findings.set(finding.checkId, finding.evidence);
  }
  return { entry, status: typeof entry.status === 'number' ? entry.status : null, body, size: body.length, findings };
};

const encodePairs = (pairs: Array<[string, string]>) => pairs.map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join('&');

const replacePair = (text: string, point: InputPoint, value: string) => {
  const pairs = Array.from(new URLSearchParams(text).entries());
  let seen = 0;
  for (const pair of pairs) {
    if (pair[0] !== point.name) continue;
    if (seen === point.index) pair[1] = value;
    seen += 1;
  }
  return encodePairs(pairs);
};

const setAtPath = (root: any, path: Array<string | number>, value: unknown) => {
  let node = root;
  for (let index = 0; index < path.length - 1; index += 1) node = node?.[path[index]];
  if (node && typeof node === 'object') node[path[path.length - 1]] = value;
};

/** The same request with one input given another value. Null when the input cannot be found again. */
export const applyPayload = (entry: ProxyEntry, point: InputPoint, value: string): RepeatRequestOverrides | null => {
  if (point.in === 'path') {
    const segments = (entry.path || '').split('/');
    let seen = 0;
    const at = segments.findIndex((segment, index) => pathTemplate(entry.path || '/').split('/')[index] !== segment && point.name === pathTemplate(`/${segment}`).slice(1) && seen++ === point.index);
    if (at === -1) return null;
    segments[at] = encodeURIComponent(value);
    const url = buildEntryUrl(entry);
    const origin = /^[a-z]+:\/\/[^/]+/i.exec(url)?.[0] || '';
    return { url: `${origin}${segments.join('/')}${entry.query || ''}` };
  }
  if (point.in === 'query') {
    const base = buildEntryUrl(entry).split('?')[0].split('#')[0];
    return { url: `${base}?${replacePair((entry.query || '').replace(/^\?/, ''), point, value)}` };
  }
  if (point.in === 'form') return { body: replacePair(requestBodyOf(entry), point, value) };
  const json = parseJsonBody(entry);
  if (json === undefined) return null;
  if (point.in === 'json') {
    const leaf = jsonLeaves(json).find((candidate) => jsonPathName(candidate.path) === point.name);
    if (!leaf) return null;
    setAtPath(json, leaf.path, value);
    return { body: JSON.stringify(json) };
  }
  const documentLeaf = jsonLeaves(json).find((candidate) => jsonPathName(candidate.path) === 'query');
  if (!documentLeaf || typeof documentLeaf.value !== 'string') return null;
  const literal = graphqlLiterals(documentLeaf.value).filter((candidate) => candidate.name === point.name)[point.index];
  if (!literal) return null;
  const document = documentLeaf.value;
  setAtPath(json, documentLeaf.path, `${document.slice(0, literal.start)}${JSON.stringify(value)}${document.slice(literal.end)}`);
  return { body: JSON.stringify(json) };
};

const around = (text: string, needle: string, span = 50) => {
  const at = text.indexOf(needle);
  if (at === -1) return '';
  const start = Math.max(0, at - span);
  const end = Math.min(text.length, at + needle.length + span);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`;
};

/**
 * Where `needle` is in the page as markup the browser would build. Inside an HTML comment it is
 * text: error pages often quote the input there.
 */
export const markupOutsideComments = (body: string, needle: string) => {
  for (let at = body.indexOf(needle); at !== -1; at = body.indexOf(needle, at + 1)) {
    if (body.lastIndexOf('<!--', at) <= body.lastIndexOf('-->', at)) return at;
  }
  return -1;
};

const isHtml = (entry: ProxyEntry) => /html/i.test(getHeaderValue(entry.responseHeaders, 'content-type'));

/** Probes the inputs of one request. `send` is called one request at a time. */
export const runProbe = async (entry: ProxyEntry, send: ProbeSend, options: ProbeOptions = {}): Promise<ProbeReport> => {
  const checks = new Set<ProbeCheck>(options.checks?.length ? options.checks : PROBE_CHECKS);
  const maxRequests = options.maxRequests && options.maxRequests > 0 ? options.maxRequests : DEFAULT_MAX_REQUESTS;
  const wanted = options.params?.length ? new Set(options.params.map((name) => name.toLowerCase())) : null;
  const all = inputPoints(entry);
  const points = wanted ? all.filter((point) => wanted.has(point.name.toLowerCase())) : all;
  const label = (point: InputPoint) => `${point.in} ${point.name}`;

  const report: ProbeReport = {
    target: { id: entry.id, method: entry.method, url: buildEntryUrl(entry) },
    baseline: { status: null, size: 0, stable: false },
    tried: [],
    skipped: [],
    requests: 0,
    anomalies: [],
    notes: [],
  };
  if (!points.length) {
    report.notes.push(
      wanted
        ? `This request has no input named ${options.params!.join(', ')}. Its inputs: ${all.map(label).join(', ') || 'none'}.`
        : 'This request has no input to probe: no query, form, JSON or GraphQL value, and no object id in its path.',
    );
    return report;
  }

  let exhausted = false;
  const attempt = async (overrides: RepeatRequestOverrides): Promise<Observation | null> => {
    if (report.requests >= maxRequests || options.shouldStop?.()) {
      exhausted = true;
      return null;
    }
    report.requests += 1;
    const answer = await send(overrides);
    return answer ? observe(answer) : null;
  };

  // Twice as captured: what changes on its own from one answer to the next is not a reaction to a payload.
  const first = await attempt({});
  const second = await attempt({});
  if (!first || !second) {
    report.notes.push('The request got no answer when sent again as captured: nothing was probed.');
    return report;
  }
  const drift = Math.abs(first.size - second.size);
  const stable = first.status === second.status && drift <= Math.max(64, first.size * 0.2);
  const tolerance = Math.max(16, drift * 2);
  report.baseline = { status: first.status, size: first.size, stable };
  if (first.findings.size) {
    report.notes.push(
      `As captured, the answer already shows ${Array.from(first.findings.keys()).join(', ')}: a payload cannot make it appear. ` +
        'Probe a request to this endpoint that the server answered normally.',
    );
  }
  if (!stable) report.notes.push('The answer changes from one identical request to the next: true/false comparisons were not attempted.');
  const differs = (a: Observation, b: Observation) => a.status !== b.status || Math.abs(a.size - b.size) > tolerance;

  for (const point of points) {
    if (exhausted) {
      report.skipped.push(label(point));
      continue;
    }
    report.tried.push(label(point));
    const found = new Set<AnomalyKind>();
    const add = (kind: AnomalyKind, confidence: Anomaly['confidence'], payload: string, evidence: string, seen: Observation) => {
      if (found.has(kind)) return;
      found.add(kind);
      report.anomalies.push({ in: point.in, name: point.name, kind, title: TITLES[kind], confidence, payload, evidence, entryId: seen.entry.id });
    };
    const tryValue = async (value: string) => {
      const overrides = applyPayload(entry, point, value);
      if (!overrides) return null;
      const seen = await attempt(overrides);
      if (!seen) return null;
      // Whatever the payload was meant for, a response that shows a failure is worth knowing.
      if (seen.findings.has('sql-error') && !first.findings.has('sql-error')) add('sql-error', 'confirmed', value, seen.findings.get('sql-error')!, seen);
      if (seen.findings.has('file-contents-disclosed') && !first.findings.has('file-contents-disclosed')) {
        add('file-read', 'confirmed', value, seen.findings.get('file-contents-disclosed')!, seen);
      }
      const broke =
        ((seen.status ?? 0) >= 500 && (first.status ?? 0) < 500) ||
        ['stack-trace', 'interactive-debugger', 'debug-mode'].some((id) => seen.findings.has(id) && !first.findings.has(id));
      if (broke && !found.has('sql-error')) {
        add('error', 'confirmed', value, `${seen.status ?? 'no status'}${seen.findings.get('stack-trace') ? `: ${seen.findings.get('stack-trace')}` : ''}`, seen);
      }
      return seen;
    };
    const original = point.value;
    const kind = valueKind(original);

    if (checks.has('sqli')) {
      await tryValue(`${original}'`);
      if (stable && !found.has('sql-error')) {
        const pairs: Array<[string, string]> = [
          [`${original}' AND '1'='1`, `${original}' AND '1'='2`],
          [`${original}' OR '1'='1`, `${original}' OR '1'='2`],
          ...(kind === 'number'
            ? ([
                [`${original} AND 1=1`, `${original} AND 1=2`],
                [`${original} OR 1=1`, `${original} OR 1=2`],
              ] as Array<[string, string]>)
            : []),
        ];
        for (const [truthy, falsy] of pairs) {
          if (found.has('sql-error') || found.has('sqli-boolean')) break;
          const whenTrue = await tryValue(truthy);
          const whenFalse = await tryValue(falsy);
          if (!whenTrue || !whenFalse || !differs(whenTrue, whenFalse)) continue;
          // Once more each: a page that changes by itself would not give the same two answers again.
          const trueAgain = await tryValue(truthy);
          const falseAgain = await tryValue(falsy);
          if (!trueAgain || !falseAgain || differs(whenTrue, trueAgain) || differs(whenFalse, falseAgain)) continue;
          add(
            'sqli-boolean',
            'likely',
            truthy,
            `true: ${whenTrue.status} ${whenTrue.size} bytes, false (${falsy}): ${whenFalse.status} ${whenFalse.size} bytes, the same on a second try`,
            whenTrue,
          );
        }
      }
    }

    if (checks.has('xss')) {
      const value = `${original}${XSS_PAYLOAD}`;
      const seen = await tryValue(value);
      const at = seen && isHtml(seen.entry) ? markupOutsideComments(seen.body, `${MARK}<i7>`) : -1;
      if (seen && at !== -1) {
        const quotes = seen.body.startsWith(XSS_PAYLOAD, at) ? ', quotes too' : '';
        add('xss', 'confirmed', value, `< and > come back as sent${quotes}: ${around(seen.body.slice(Math.max(0, at - 60)), `${MARK}<i7>`)}`, seen);
      }
    }

    if (checks.has('traversal') && (kind === 'path' || FILE_NAME.test(point.name))) {
      for (const value of TRAVERSALS) {
        if (found.has('file-read')) break;
        await tryValue(value);
      }
    }

    if (checks.has('redirect') && (kind === 'url' || kind === 'path' || REDIRECT_NAME.test(point.name))) {
      const seen = await tryValue(REDIRECT_TARGET);
      const location = seen ? getHeaderValue(seen.entry.responseHeaders, 'location') : '';
      if (seen && /^(https?:)?\/\/probe\.hermes\.invalid/i.test(location)) add('open-redirect', 'confirmed', REDIRECT_TARGET, `${seen.status} Location: ${location}`, seen);
    }

    const evaluated = (seen: Observation | null, needle: string) => Boolean(seen && seen.body.includes(needle) && !first.body.includes(needle));
    if (checks.has('eval')) {
      const seen = await tryValue(SUM);
      if (evaluated(seen, SUM_RESULT)) add('code-eval', 'confirmed', SUM, `${SUM} came back as ${SUM_RESULT}: ${around(seen!.body, SUM_RESULT)}`, seen!);
    }
    if (checks.has('cmd')) {
      for (const suffix of [`;echo ${MARK}$((${SUM}))`, `|echo ${MARK}$((${SUM}))`, `$(echo ${MARK}$((${SUM})))`]) {
        if (found.has('command-injection')) break;
        const seen = await tryValue(`${original}${suffix}`);
        if (evaluated(seen, `${MARK}${SUM_RESULT}`)) {
          add('command-injection', 'confirmed', `${original}${suffix}`, `the shell printed ${MARK}${SUM_RESULT}: ${around(seen!.body, `${MARK}${SUM_RESULT}`)}`, seen!);
        }
      }
    }
    if (checks.has('template') && !found.has('command-injection')) {
      for (const expression of [`${MARK}{{${SUM}}}`, `${MARK}\${${SUM}}`, `${MARK}<%= ${SUM} %>`]) {
        if (found.has('template-injection')) break;
        const seen = await tryValue(expression);
        if (evaluated(seen, `${MARK}${SUM_RESULT}`)) {
          add('template-injection', 'confirmed', expression, `it came back as ${MARK}${SUM_RESULT}: ${around(seen!.body, `${MARK}${SUM_RESULT}`)}`, seen!);
        }
      }
    }
    if (exhausted) {
      // Counted as tried only when all its payloads were sent.
      report.tried.pop();
      report.skipped.push(label(point));
    }
  }
  if (report.skipped.length) {
    report.notes.push(`Stopped at ${maxRequests} requests: raise --max-requests, or name the inputs to try with --param.`);
  }
  return report;
};
