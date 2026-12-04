// @vitest-environment node
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { applyPayload, markupOutsideComments, runProbe, type ProbeSend } from '../../electron/src/main/probe';
import { isInScope, loadScope, normalizeScopeHost, saveScope } from '../../electron/src/main/scope';
import { buildSurface, graphqlLiterals, inputPoints, valueKind } from '../../electron/src/main/surface';
import type { ProxyEntry, RepeatRequestOverrides } from '../../electron/src/main/types';
import { EXIT_USAGE, formatProbeReport, formatSurface, run } from '../../electron/src/cli';

let nextId = 0;
const exchange = (overrides: Partial<ProxyEntry> = {}): ProxyEntry =>
  ({
    id: `1700000000000-${String((nextId += 1)).padStart(8, '0')}`,
    kind: 'http',
    method: 'GET',
    status: 200,
    protocol: 'https:',
    host: 'shop.example',
    path: '/',
    query: '',
    requestHeaders: {},
    responseHeaders: { 'content-type': 'text/html' },
    responseBody: '<html><body>ok</body></html>',
    ...overrides,
  }) as ProxyEntry;

const form = (body: string, overrides: Partial<ProxyEntry> = {}) =>
  exchange({ method: 'POST', requestHeaders: { 'content-type': 'application/x-www-form-urlencoded' }, requestBody: body, ...overrides });
const json = (body: unknown, overrides: Partial<ProxyEntry> = {}) =>
  exchange({ method: 'POST', requestHeaders: { 'content-type': 'application/json' }, requestBody: JSON.stringify(body), ...overrides });

describe('inputs of a request', () => {
  it('finds them in the path, the query, a form, JSON and a GraphQL document', () => {
    const names = (entry: ProxyEntry) => inputPoints(entry).map((point) => `${point.in} ${point.name}#${point.index}=${point.value}`);
    expect(names(exchange({ path: '/users/42/orders/7', query: '?sort=date&tag=a&tag=b%20c' }))).toEqual([
      'path {id}#0=42',
      'path {id}#1=7',
      'query sort#0=date',
      'query tag#0=a',
      'query tag#1=b c',
    ]);
    expect(names(form('user=ann&pass=s3cret'))).toEqual(['form user#0=ann', 'form pass#0=s3cret']);
    expect(names(json({ user: { name: 'ann', age: 30 }, tags: ['a', 'b', 'c'], ok: true, none: null }))).toEqual([
      'json user.name#0=ann',
      'json user.age#0=30',
      'json tags[0]#0=a',
      'json tags[1]#0=b',
      'json ok#0=true',
      'json none#0=',
    ]);
    const graphql = json({ query: '{ pastes(filter: "x\\"y", public: true) { id } user(name:"ann") { id } }', variables: { limit: 5 } });
    expect(names(graphql)).toEqual(['graphql filter#0=x"y', 'graphql name#0=ann', 'json variables.limit#0=5']);
    expect(names(exchange({ method: 'POST', requestBody: '<root><user>ann</user></root>' }))).toEqual([]);
  });

  it('reads GraphQL string literals, not comments or block strings', () => {
    const document = '# say "no"\nquery { a(x: "one") """doc "q" """ b(y:"two\\n") c("bare") }';
    expect(graphqlLiterals(document).map(({ name, value }) => [name, value])).toEqual([['x', 'one'], ['y', 'two\n'], ['string', 'bare']]);
  });

  it('says what kind of value an input holds', () => {
    expect(['42', '-1.5', 'true', 'https://a.example/x', '//a.example', 'a@b.example', '{"a":1}', '', '../etc', 'include.php', 'hello'].map(valueKind)).toEqual([
      'number', 'number', 'boolean', 'url', 'url', 'email', 'json', 'empty', 'path', 'path', 'text',
    ]);
  });

  it('puts a payload back where the input was, and nowhere else', () => {
    const point = (entry: ProxyEntry, name: string, index = 0) => inputPoints(entry).find((candidate) => candidate.name === name && candidate.index === index)!;
    const get = exchange({ path: '/users/42/orders/7', query: '?tag=a&tag=b&q=x' });
    expect(applyPayload(get, point(get, 'tag', 1), "b' OR 1=1")).toEqual({ url: "https://shop.example/users/42/orders/7?tag=a&tag=b'%20OR%201%3D1&q=x" });
    expect(applyPayload(get, point(get, '{id}', 1), "7'/x")).toEqual({ url: "https://shop.example/users/42/orders/7'%2Fx?tag=a&tag=b&q=x" });
    const posted = form('user=ann&pass=p');
    expect(applyPayload(posted, point(posted, 'user'), 'a&b=c')).toEqual({ body: 'user=a%26b%3Dc&pass=p' });
    const body = json({ user: { name: 'ann', age: 30 }, tags: ['a', 'b'] });
    expect(JSON.parse(applyPayload(body, point(body, 'user.age'), "30'")!.body!)).toEqual({ user: { name: 'ann', age: "30'" }, tags: ['a', 'b'] });
    expect(JSON.parse(applyPayload(body, point(body, 'tags[1]'), 'z')!.body!).tags).toEqual(['a', 'z']);
    const graphql = json({ query: '{ a(f: "x") { id } b(f: "y") { id } }' });
    expect(JSON.parse(applyPayload(graphql, point(graphql, 'f', 1), 'y" }')!.body!).query).toBe('{ a(f: "x") { id } b(f: "y\\" }") { id } }');
  });
});

describe('attack surface', () => {
  it('lists endpoints with their inputs, what is known, and a clean request to probe', () => {
    const cookie = { cookie: 'sid=abcdefgh12345678' };
    // Newest first, as the app stores them.
    const entries = [
      exchange({ path: '/item/3', query: "?q=x'", requestHeaders: cookie, status: 500, responseBody: 'You have an error in your SQL syntax near x' }),
      exchange({ path: '/item/2', query: '?q=lamp&page=2', requestHeaders: cookie, responseBody: '<html><p>Results for lamp</p></html>' }),
      exchange({ path: '/item/1', query: '?q=chair', responseBody: '<html><p>Results for chair</p></html>' }),
      exchange({ path: '/logo.png', responseHeaders: { 'content-type': 'image/png' } }),
      exchange({ path: '/about' }),
      exchange({ host: 'shop.example:8443', path: '/api', method: 'POST', requestHeaders: { 'content-type': 'application/json' }, requestBody: '{"id":7}' }),
    ];
    const surface = buildSurface(entries);
    expect(surface.map((endpoint) => `${endpoint.site} ${endpoint.method} ${endpoint.path}`)).toEqual([
      'shop.example GET /item/{id}',
      'shop.example GET /about',
      'shop.example:8443 POST /api',
    ]);
    const item = surface[0];
    expect(item).toMatchObject({ requests: 3, statuses: [200, 500], authenticated: 'mixed', severity: 'high', entryId: entries[1].id });
    expect(item.checks).toEqual(expect.arrayContaining(['sql-error', 'server-error']));
    // What every page has (missing headers) is not about this endpoint.
    expect(item.checks).not.toContain('missing-csp');
    expect(item.params).toEqual([
      { in: 'path', name: '{id}', kind: 'number', example: '1', values: 3, reflected: false },
      // The value shown comes from a request the server accepted, not from the one that broke it.
      { in: 'query', name: 'q', kind: 'text', example: 'chair', values: 3, reflected: true },
      { in: 'query', name: 'page', kind: 'number', example: '2', values: 1, reflected: false },
    ]);
    expect(buildSurface(entries, { includeStatic: true }).map((endpoint) => endpoint.path)).toContain('/logo.png');
  });

  it('prints one line per endpoint and folds those with nothing to say', () => {
    const text = formatSurface([
      {
        site: 'shop.example', method: 'GET', path: '/item/{id}', requests: 3, statuses: [200, 500], type: 'text/html', authenticated: 'mixed',
        params: [
          { in: 'path', name: '{id}', kind: 'number', example: '1', values: 3, reflected: false },
          { in: 'query', name: 'q', kind: 'text', example: 'chair', values: 3, reflected: true },
        ],
        severity: 'high', checks: ['sql-error'], entryId: '1700000000000-aaaabbbb12345678',
      },
      { site: 'shop.example', method: 'GET', path: '/about', requests: 1, statuses: [200], type: 'text/html', authenticated: 'no', params: [], severity: null, checks: [], entryId: 'x' },
    ]);
    expect(text.split('\n')).toEqual([
      'shop.example  (2 endpoints)',
      '  12345678 GET  /item/{id}  3 requests, 200/500, text/html, auth on some  [high: sql-error]',
      '      path: {id}=1 (number, 3 values)',
      '      query: q=chair (text, 3 values, reflected)',
      '  1 more with no input and no finding: GET /about',
    ]);
  });
});

/** A server with the usual holes, one per input name. Counts what it is sent. */
const vulnerableServer = (original: ProxyEntry) => {
  const sent: RepeatRequestOverrides[] = [];
  const send: ProbeSend = async (overrides) => {
    sent.push(overrides);
    const url = new URL(overrides.url || `https://shop.example${original.path}${original.query}`);
    const value = (name: string) => url.searchParams.get(name) ?? '';
    let status = 200;
    let body = '<html><body><h1>Shop</h1>';
    const headers: Record<string, string> = { 'content-type': 'text/html' };
    // error: the quote reaches the SQL text.
    if ((value('id').match(/'/g) || []).length % 2 === 1) body += "<p>You have an error in your SQL syntax near '''</p>";
    // blind: no error is shown, but the rows depend on the condition.
    const blind = value('cat');
    if (/' (AND|OR) '1'='1$/.test(blind) || blind === 'tools') body += '<li>Lamp</li><li>Chair</li><li>Desk</li><li>Shelf</li>';
    else if (/' OR '1'='2$/.test(blind)) body += '<li>Lamp</li><li>Chair</li><li>Desk</li><li>Shelf</li>';
    body += `<p>Hello ${value('name')}</p><!-- debug: ${value('note')} -->`;
    if (value('file').includes('etc/passwd')) body += 'root:x:0:0:root:/root:/bin/bash\n';
    if (/^https?:\/\//.test(value('next'))) {
      status = 302;
      headers.location = value('next');
    }
    if (/^[\d*+ ]+$/.test(value('calc'))) body += `<p>= ${Function(`return ${value('calc')}`)()}</p>`;
    const shell = /[;|]echo (\w+)\$\(\((\d+)\*(\d+)\)\)/.exec(value('host'));
    if (shell) body += `<pre>${shell[1]}${Number(shell[2]) * Number(shell[3])}</pre>`;
    const template = /^(\w+)\{\{(\d+)\*(\d+)\}\}$/.exec(value('greeting'));
    if (template) body += `<p>${template[1]}${Number(template[2]) * Number(template[3])}</p>`;
    if (value('crash').includes("'")) status = 500;
    body += '</body></html>';
    return exchange({ path: url.pathname, query: url.search, status, responseHeaders: headers, responseBody: body });
  };
  return { send, sent };
};

describe('probing a request', () => {
  const target = exchange({
    path: '/search',
    query: '?id=4&cat=tools&name=ann&note=n&file=help.txt&next=/home&calc=1&host=db1&greeting=hi&crash=a&plain=x',
  });

  it('reports each input that reacts, with the request that shows it, and nothing for the others', async () => {
    const { send, sent } = vulnerableServer(target);
    const report = await runProbe(target, send);
    expect(report.baseline).toEqual({ status: 200, size: expect.any(Number), stable: true });
    expect(report.anomalies.map((anomaly) => `${anomaly.name}: ${anomaly.kind} (${anomaly.confidence})`).sort()).toEqual([
      'calc: code-eval (confirmed)',
      'cat: sqli-boolean (likely)',
      'crash: error (confirmed)',
      'file: file-read (confirmed)',
      'greeting: template-injection (confirmed)',
      'host: command-injection (confirmed)',
      'id: sql-error (confirmed)',
      'name: xss (confirmed)',
      'next: open-redirect (confirmed)',
    ]);
    expect(report.tried).toHaveLength(11);
    expect(report.requests).toBe(sent.length);
    const byName = Object.fromEntries(report.anomalies.map((anomaly) => [anomaly.name, anomaly]));
    expect(byName.id).toMatchObject({ in: 'query', payload: "4'", evidence: expect.stringContaining('error in your SQL syntax') });
    expect(byName.cat.payload).toBe("tools' AND '1'='1");
    expect(byName.cat.evidence).toContain("false (tools' AND '1'='2)");
    expect(byName.host.payload).toBe('db1;echo hx7$((6007*7))');
    expect(byName.calc.evidence).toContain('42049');
    expect(byName.next.evidence).toBe('302 Location: https://probe.hermes.invalid/x');
    // Each anomaly names a request that was really sent.
    expect(byName.name.entryId).toMatch(/^1700000000000-/);
    // "note" is reflected too, but inside a comment: that is not markup.
    expect(byName.note).toBeUndefined();
    expect(byName.plain).toBeUndefined();
  });

  it('only sends what was asked for, and stops at the budget', async () => {
    const only = vulnerableServer(target);
    const narrowed = await runProbe(target, only.send, { params: ['NAME'], checks: ['xss'] });
    expect(narrowed.tried).toEqual(['query name']);
    expect(only.sent).toHaveLength(3); // twice as captured, one payload
    expect(narrowed.anomalies.map((anomaly) => anomaly.kind)).toEqual(['xss']);

    const limited = vulnerableServer(target);
    const cut = await runProbe(target, limited.send, { maxRequests: 12 });
    expect(limited.sent).toHaveLength(12);
    expect(cut.requests).toBe(12);
    expect(cut.skipped.length).toBeGreaterThan(8);
    expect(cut.tried.length + cut.skipped.length).toBe(11);
    expect(cut.notes.join(' ')).toContain('Stopped at 12 requests');

    const stopped = vulnerableServer(target);
    await runProbe(target, stopped.send, { shouldStop: () => stopped.sent.length >= 5 });
    expect(stopped.sent).toHaveLength(5);
  });

  it('does not take a page that changes by itself for a reaction', async () => {
    let calls = 0;
    const noisy: ProbeSend = async () => {
      calls += 1;
      return exchange({ responseBody: `<html>${'x'.repeat(calls % 2 ? 500 : 3000)}</html>` });
    };
    const report = await runProbe(exchange({ query: '?cat=tools' }), noisy, { checks: ['sqli'] });
    expect(report.baseline.stable).toBe(false);
    expect(report.anomalies).toEqual([]);
    expect(report.notes.join(' ')).toContain('changes from one identical request to the next');
    expect(calls).toBe(3);
  });

  it('says so when there is nothing to compare with or nothing to probe', async () => {
    const dead = await runProbe(target, async () => null);
    expect(dead.requests).toBe(2);
    expect(dead.notes).toEqual(['The request got no answer when sent again as captured: nothing was probed.']);
    const { send, sent } = vulnerableServer(target);
    expect((await runProbe(exchange({ path: '/about' }), send)).notes[0]).toContain('no input to probe');
    expect((await runProbe(target, send, { params: ['nope'] })).notes[0]).toContain('no input named nope');
    expect(sent).toHaveLength(0);
    const failing: ProbeSend = async () => exchange({ responseBody: 'You have an error in your SQL syntax near x' });
    const already = await runProbe(exchange({ query: "?id=1'" }), failing, { checks: ['sqli'] });
    expect(already.anomalies).toEqual([]);
    expect(already.notes[0]).toContain('already shows sql-error');
  });

  it('tells markup from text quoted in a comment', () => {
    expect(markupOutsideComments('<!-- a <i7> --><p><i7></p>', '<i7>')).toBe(18);
    expect(markupOutsideComments('<p>x</p><!-- a <i7> -->', '<i7>')).toBe(-1);
    expect(markupOutsideComments('<!-- a --> <i7>', '<i7>')).toBe(11);
  });

  it('prints the report in a few lines', () => {
    const text = formatProbeReport({
      target: { id: 'a', method: 'GET', url: 'https://shop.example/search?id=4' },
      baseline: { status: 200, size: 4500, stable: true },
      tried: ['query id', 'query plain'],
      skipped: ['query late'],
      requests: 31,
      anomalies: [{ in: 'query', name: 'id', kind: 'sql-error', title: 'SQL error caused by a quote', confidence: 'confirmed', payload: "4'", evidence: 'You have an error', entryId: '1700000000000-aaaabbbb12345678' }],
      notes: ['Stopped at 31 requests: raise --max-requests, or name the inputs to try with --param.'],
    });
    expect(text.split('\n')).toEqual([
      'Probed GET https://shop.example/search?id=4: 2 inputs, 31 requests. As captured it answers 200, 4.5kB.',
      '[confirmed] query id: SQL error caused by a quote  (sql-error, request 12345678)',
      "    sent: 4'",
      '    You have an error',
      'Nothing unusual from: query plain',
      'Not tried: query late',
      'Stopped at 31 requests: raise --max-requests, or name the inputs to try with --param.',
    ]);
  });
});

describe('scope', () => {
  it('accepts hosts, with a port or a wildcard, and nothing else', () => {
    expect(normalizeScopeHost(' HTTPS://Shop.Example:8443/path?x=1 ')).toBe('shop.example:8443');
    expect(normalizeScopeHost('*.shop.example')).toBe('*.shop.example');
    expect(normalizeScopeHost('10.0.0.5')).toBe('10.0.0.5');
    for (const bad of ['', '*', '*.', 'shop.*', 'a b', 'shop.example:port', '*shop.example']) expect(normalizeScopeHost(bad)).toBeNull();
  });

  it('covers every port of a host unless a port is given, and subdomains only with a wildcard', () => {
    const scope = ['shop.example', 'api.test:8443', '*.lab.example'];
    expect(['shop.example', 'shop.example:81', 'SHOP.example:443', 'api.test:8443', 'a.lab.example', 'a.b.lab.example:9000'].map((host) => isInScope(host, scope))).toEqual(
      Array(6).fill(true),
    );
    expect(['www.shop.example', 'shop.example.evil.test', 'evilshop.example', 'api.test', 'api.test:8444', 'lab.example', 'notlab.example', ''].map((host) => isInScope(host, scope))).toEqual(
      Array(8).fill(false),
    );
    // This computer's own services can always be probed.
    expect(['localhost:3000', '127.0.0.1', '[::1]:8080', 'app.localhost'].map((host) => isInScope(host, []))).toEqual(Array(4).fill(true));
    expect(isInScope('localhost.evil.test', [])).toBe(false);
  });

  it('is kept in a file, and a damaged file means nothing is in scope', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-scope-')), 'scope.json');
    expect(loadScope(file)).toEqual([]);
    saveScope(file, ['shop.example']);
    expect(loadScope(file)).toEqual(['shop.example']);
    fs.writeFileSync(file, '["ok.example", "not a host", 7]');
    expect(loadScope(file)).toEqual(['ok.example']);
    fs.writeFileSync(file, '{broken');
    expect(loadScope(file)).toEqual([]);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
});

describe('hermes probe, surface and scope', () => {
  const cli = async (argv: string[], answer: unknown) => {
    const out: string[] = [];
    const calls: Array<{ method: string; pathname: string; options: any }> = [];
    const io = { out: (text: string) => out.push(text), err: () => undefined, raw: (text: string) => out.push(text) };
    const code = await run(argv, async (method, pathname, options = {}) => (calls.push({ method, pathname, options }), answer), io);
    return { code, out: out.join('\n'), calls };
  };

  it('sends the options of a probe', async () => {
    const report = { target: { id: 'a', method: 'GET', url: 'u' }, baseline: { status: 200, size: 1, stable: true }, tried: [], skipped: [], requests: 2, anomalies: [], notes: [] };
    const { calls } = await cli(['probe', '12345678', '--param', 'id', '--param', 'q', '--checks', 'sqli, xss', '--max-requests', '50'], report);
    expect(calls[0]).toMatchObject({ method: 'POST', pathname: '/entries/12345678/probe', options: { body: { params: ['id', 'q'], checks: ['sqli', 'xss'], maxRequests: 50 } } });
    await expect(cli(['probe'], report)).rejects.toMatchObject({ exitCode: EXIT_USAGE });
  });

  it('manages the scope', async () => {
    expect((await cli(['scope'], { scope: [] })).out).toContain('No host is in scope');
    const added = await cli(['scope', 'add', 'shop.example'], { scope: ['shop.example'], added: 'shop.example' });
    expect(added.calls[0]).toMatchObject({ method: 'POST', pathname: '/scope', options: { body: { host: 'shop.example' } } });
    expect(added.out).toBe('shop.example can now be probed.');
    expect((await cli(['scope', 'rm', 'a.example:81'], { scope: [], removed: 'a.example:81' })).calls[0]).toMatchObject({ method: 'DELETE', pathname: '/scope/a.example%3A81' });
    await expect(cli(['scope', 'add'], {})).rejects.toMatchObject({ exitCode: EXIT_USAGE });
  });
});
