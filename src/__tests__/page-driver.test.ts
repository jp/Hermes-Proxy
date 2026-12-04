// @vitest-environment node
import { PassThrough } from 'stream';
import { describe, expect, it } from 'vitest';
import { CdpConnection } from '../../electron/src/main/cdp';
import { buildDriverArgs, DriverError, normalizeUrl, PageDriver } from '../../electron/src/main/driver';
import { findJsonPaths, findText } from '../../electron/src/main/search';
import type { ProxyEntry } from '../../electron/src/main/types';
import { CliError, EXIT_USAGE, formatLists, formatPageReport, formatSnapshot, parseFieldSpec, run, type PageReport } from '../../electron/src/cli';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The far end of the debugging pipe: answers calls, and can send events. */
const fakeBrowser = (answers: Record<string, (params: any) => unknown> = {}) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const calls: Array<{ method: string; params: any; sessionId?: string }> = [];
  const defaults: Record<string, (params: any) => unknown> = {
    'Target.getTargets': () => ({ targetInfos: [{ targetId: 't1', type: 'page' }] }),
    'Target.attachToTarget': () => ({ sessionId: 's1' }),
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'main' } } }),
    'Browser.getVersion': () => ({ userAgent: 'Mozilla/5.0 HeadlessChrome/140.0' }),
    'Runtime.evaluate': () => ({ result: { value: { url: 'https://shop.example/', title: 'Shop' } } }),
  };
  let pending = '';
  input.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    for (let end = pending.indexOf('\0'); end !== -1; end = pending.indexOf('\0')) {
      const message = JSON.parse(pending.slice(0, end));
      pending = pending.slice(end + 1);
      calls.push(message);
      const answer = (answers[message.method] || defaults[message.method] || (() => ({})))(message.params);
      const reply = answer instanceof Error ? { error: { message: answer.message } } : { result: answer };
      output.write(`${JSON.stringify({ id: message.id, ...reply })}\0`);
    }
  });
  let exit = () => undefined as void;
  return {
    calls,
    emit: (method: string, params: object, sessionId = 's1') => output.write(`${JSON.stringify({ method, params, sessionId })}\0`),
    transport: { input, output, kill: () => exit(), onExit: (listener: () => void) => (exit = listener) },
    methods: () => calls.map((call) => call.method),
  };
};

const startDriver = async (answers: Record<string, (params: any) => unknown> = {}, show = false) => {
  const browser = fakeBrowser(answers);
  const driver = new PageDriver(browser.transport, { browserName: 'Fake', show });
  await driver.start();
  return { browser, driver };
};

describe('debugging pipe', () => {
  it('reads messages whatever way the bytes are cut, and matches answers to calls', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const cdp = new CdpConnection(input, output);
    const events: any[] = [];
    cdp.on('Page.loaded', (params, sessionId) => events.push([params, sessionId]));
    const first = cdp.send('A.one');
    const second = cdp.send('A.two', { x: 1 }, 's9');
    expect(input.read().toString()).toBe('{"id":1,"method":"A.one","params":{}}\0{"id":2,"method":"A.two","params":{"x":1},"sessionId":"s9"}\0');
    const bytes = Buffer.from('{"id":2,"result":{"n":"é"}}\0{"method":"Page.loaded","params":{"ok":true},"sessionId":"s9"}\0{"id":1,"error":{"message":"no"}}\0');
    for (let at = 0; at < bytes.length; at += 7) output.write(bytes.subarray(at, at + 7));
    await expect(second).resolves.toEqual({ n: 'é' });
    await expect(first).rejects.toThrow('A.one: no');
    expect(events).toEqual([[{ ok: true }, 's9']]);
  });

  it('ends the calls still waiting when the browser goes away', async () => {
    const output = new PassThrough();
    const cdp = new CdpConnection(new PassThrough(), output);
    const waiting = cdp.send('A.never');
    output.end();
    await expect(waiting).rejects.toThrow('closed its debugging pipe');
    await expect(cdp.send('A.after')).rejects.toThrow('The browser is closed.');
  });
});

describe('driven browser', () => {
  it('is started on a pipe, never on a debugging port, and without a window unless asked', () => {
    const launch = { executablePath: '/chrome', browserName: 'Chrome', profileDir: '/tmp/p', proxyPort: 8001, spkiFingerprint: 'abc=', show: false };
    const args = buildDriverArgs(launch);
    expect(args).toContain('--remote-debugging-pipe');
    expect(args.some((arg) => arg.startsWith('--remote-debugging-port'))).toBe(false);
    expect(args).toContain('--proxy-server=http://127.0.0.1:8001');
    expect(args).toContain('--headless=new');
    expect(buildDriverArgs({ ...launch, show: true })).not.toContain('--headless=new');
  });

  it('completes an address typed without a scheme', () => {
    expect(normalizeUrl('example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(normalizeUrl('lab.example.com:4280/x')).toBe('https://lab.example.com:4280/x');
    expect(normalizeUrl('localhost:3000')).toBe('https://localhost:3000');
    expect(normalizeUrl('http://example.com')).toBe('http://example.com');
    expect(normalizeUrl('about:blank')).toBe('about:blank');
    expect(() => normalizeUrl(' ')).toThrow(DriverError);
  });

  it('does not announce itself as a headless browser', async () => {
    const { browser } = await startDriver();
    expect(browser.calls.find((call) => call.method === 'Network.setUserAgentOverride')?.params).toEqual({ userAgent: 'Mozilla/5.0 Chrome/140.0' });
    const shown = await startDriver({}, true);
    expect(shown.browser.methods()).not.toContain('Network.setUserAgentOverride');
  });

  it('reports the requests an action caused, once the page has gone quiet', async () => {
    const holder: { browser?: ReturnType<typeof fakeBrowser> } = {};
    const { browser, driver } = await startDriver({
      'Page.navigate': () => {
        const emit = holder.browser!.emit;
        emit('Page.frameStartedLoading', { frameId: 'main' });
        emit('Network.requestWillBeSent', { requestId: 'r1', type: 'Document', request: { url: 'https://shop.example/', method: 'GET' } });
        emit('Network.requestWillBeSent', { requestId: 'x', type: 'Image', request: { url: 'data:image/png;base64,AAAA', method: 'GET' } });
        setTimeout(() => {
          emit('Network.responseReceived', { requestId: 'r1', response: { status: 200 } });
          emit('Network.loadingFinished', { requestId: 'r1' });
          emit('Page.frameStoppedLoading', { frameId: 'main' });
          emit('Network.requestWillBeSent', { requestId: 'r2', type: 'Fetch', request: { url: 'https://shop.example/api/items', method: 'POST' } });
          // A socket that stays open must not keep the action waiting.
          emit('Network.requestWillBeSent', { requestId: 'r3', type: 'WebSocket', request: { url: 'wss://shop.example/live', method: 'GET' } });
          // Another tab's traffic is not this page's.
          emit('Network.requestWillBeSent', { requestId: 'r9', type: 'Fetch', request: { url: 'https://other.example/', method: 'GET' } }, 'other');
        }, 100);
        setTimeout(() => {
          emit('Network.responseReceived', { requestId: 'r2', response: { status: 201 } });
          emit('Network.loadingFinished', { requestId: 'r2' });
        }, 400);
        return {};
      },
    });
    holder.browser = browser;
    const started = Date.now();
    const report = await driver.perform({ action: 'goto', url: 'shop.example' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(850); // 400 ms of activity, then the quiet time
    expect(browser.calls.find((call) => call.method === 'Page.navigate')).toMatchObject({ params: { url: 'https://shop.example' }, sessionId: 's1' });
    expect(report.page).toEqual({ url: 'https://shop.example/', title: 'Shop' });
    expect(report.stillLoading).toBe(false);
    expect(report.requests.map(({ method, url, type, status }) => ({ method, url, type, status }))).toEqual([
      { method: 'GET', url: 'https://shop.example/', type: 'Document', status: 200 },
      { method: 'POST', url: 'https://shop.example/api/items', type: 'Fetch', status: 201 },
      { method: 'GET', url: 'wss://shop.example/live', type: 'WebSocket', status: null },
    ]);
    // The next action starts its own list.
    expect((await driver.perform({ action: 'info' })).requests).toEqual([]);
  });

  it('follows a redirect as two requests, and says when the page never went quiet', async () => {
    const holder: { browser?: ReturnType<typeof fakeBrowser> } = {};
    const { browser, driver } = await startDriver({
      'Page.reload': () => {
        holder.browser!.emit('Network.requestWillBeSent', { requestId: 'r1', type: 'Document', request: { url: 'http://shop.example/', method: 'GET' } });
        holder.browser!.emit('Network.requestWillBeSent', {
          requestId: 'r1',
          type: 'Document',
          redirectResponse: { status: 301 },
          request: { url: 'https://shop.example/', method: 'GET' },
        });
        return {};
      },
    });
    holder.browser = browser;
    const report = await driver.perform({ action: 'reload', timeoutMs: 400 });
    expect(report.stillLoading).toBe(true);
    expect(report.requests.map((request) => `${request.status} ${request.url}`)).toEqual(['301 http://shop.example/', 'null https://shop.example/']);
  });

  it('accepts the dialogs a page opens and reports them', async () => {
    const holder: { browser?: ReturnType<typeof fakeBrowser> } = {};
    const { browser, driver } = await startDriver({
      'Page.navigate': () => {
        holder.browser!.emit('Page.javascriptDialogOpening', { type: 'alert', message: '7331' });
        return {};
      },
    });
    holder.browser = browser;
    const report = await driver.perform({ action: 'goto', url: 'https://x.example/?q=<script>alert(7331)</script>' });
    expect(report.dialogs).toEqual([{ type: 'alert', message: '7331' }]);
    expect(browser.calls.find((call) => call.method === 'Page.handleJavaScriptDialog')?.params).toEqual({ accept: true });
  });

  it('clicks with the mouse where the element is, and types into the focused field', async () => {
    const { browser, driver } = await startDriver({
      'Runtime.evaluate': ({ expression }) => {
        if (expression.includes('__hermes.locate("e3")')) return { result: { value: { x: 40.5, y: 90, description: 'button "Buy"' } } };
        if (expression.includes('__hermes.focus("e4")')) return { result: { value: { description: 'input "Email"' } } };
        if (expression.includes('__hermes.locate("e9")')) return { result: { value: { error: 'Element e9 is no longer on the page. Take a new snapshot.' } } };
        return { result: { value: { url: 'https://shop.example/', title: 'Shop' } } };
      },
    });
    expect((await driver.perform({ action: 'click', target: 'e3' })).result).toEqual({ clicked: 'button "Buy"' });
    const mouse = browser.calls.filter((call) => call.method === 'Input.dispatchMouseEvent').map((call) => call.params);
    expect(mouse.map((event) => event.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(mouse[1]).toMatchObject({ x: 40.5, y: 90, button: 'left', clickCount: 1 });

    expect((await driver.perform({ action: 'fill', target: 'e4', text: 'a@b.example', enter: true })).result).toEqual({ filled: 'input "Email"' });
    expect(browser.calls.find((call) => call.method === 'Input.insertText')?.params).toEqual({ text: 'a@b.example' });
    const keys = browser.calls.filter((call) => call.method === 'Input.dispatchKeyEvent').map((call) => `${call.params.type} ${call.params.key}`);
    expect(keys).toEqual(['keyDown Enter', 'keyUp Enter']);

    await expect(driver.perform({ action: 'click', target: 'e9' })).rejects.toThrow('no longer on the page');
    await expect(driver.perform({ action: 'press', key: 'Hyper' })).rejects.toThrow('Unknown key "Hyper"');
    await expect(driver.perform({ action: 'dance' })).rejects.toThrow(DriverError);
  });

  it('reports what the page threw, and refuses to act once the browser is gone', async () => {
    const { browser, driver } = await startDriver({
      'Runtime.evaluate': ({ expression }) =>
        expression === 'nope()' ? { exceptionDetails: { exception: { description: 'ReferenceError: nope is not defined\n    at <anonymous>:1:1' } } } : { result: { value: 4 } },
    });
    await expect(driver.perform({ action: 'eval', expression: 'nope()' })).rejects.toThrow('The page threw: ReferenceError: nope is not defined');
    expect((await driver.perform({ action: 'eval', expression: '2+2' })).result).toEqual({ value: 4 });
    browser.transport.kill();
    expect(driver.closed).toBe(true);
    await expect(driver.perform({ action: 'info' })).rejects.toThrow('The browser was closed');
  });
});

const exchange = (overrides: Partial<ProxyEntry>): ProxyEntry =>
  ({
    id: 'e1',
    method: 'GET',
    status: 200,
    protocol: 'https:',
    host: 'shop.example',
    path: '/',
    query: '',
    requestHeaders: {},
    responseHeaders: {},
    ...overrides,
  }) as ProxyEntry;

describe('finding where a text comes from', () => {
  it('gives the places of a value in JSON, in document order', () => {
    const data = { items: [{ name: 'Lamp', price: 12.99 }, { name: 'Chair', 'unit price': '12.99 EUR' }], total: 2 };
    expect(findJsonPaths(data, '12.99')).toEqual({ paths: ['$.items[0].price', '$.items[1]["unit price"]'], more: 0 });
    expect(findJsonPaths(data, 'lamp')).toEqual({ paths: ['$.items[0].name'], more: 0 });
    expect(findJsonPaths({ list: ['a', 'a', 'a'] }, 'a', 2)).toEqual({ paths: ['$.list[0]', '$.list[1]'], more: 1 });
  });

  it('names the response that carries the text before the address that mentions it', () => {
    const api = exchange({ id: 'api', path: '/api/items', responseHeaders: { 'content-type': 'application/json' }, responseBody: '{"items":[{"name":"Desk Lamp"}]}' });
    const page = exchange({ id: 'page', path: '/search', query: '?q=desk%20lamp', responseHeaders: { 'content-type': 'text/html' }, responseBody: '<h1>Results</h1><li class="item">Desk   Lamp</li>' });
    const image = exchange({ id: 'img', path: '/lamp.png', responseBodyBinaryPreview: 'iVBOR', responseBody: 'desk lamp' });
    const { matches, more } = findText([api, page, image], 'Desk Lamp');
    expect(more).toBe(0);
    expect(matches.map((match) => [match.entry.id, match.where, match.paths.join() || match.snippet])).toEqual([
      ['api', 'response', '$.items[0].name'],
      ['page', 'url', 'https://shop.example/search?q=desk lamp'],
    ]);
    const html = findText([page], 'results').matches[0];
    expect(html).toMatchObject({ where: 'response', paths: [], snippet: '<h1>Results</h1><li class="item">Desk Lamp</li>' });
    // The page has it twice: in its HTML and in its address.
    expect(findText([api, page], 'lamp', 1)).toMatchObject({ matches: [{ where: 'response' }], more: 2 });
  });
});

describe('hermes page and hermes find', () => {
  const report = (overrides: Partial<PageReport> = {}): PageReport => ({
    page: { url: 'https://shop.example/products', title: 'Products' },
    result: {},
    requests: [],
    staticRequests: 0,
    dialogs: [],
    stillLoading: false,
    ...overrides,
  });

  const cli = async (argv: string[], answer: unknown) => {
    const out: string[] = [];
    const err: string[] = [];
    const calls: Array<{ method: string; pathname: string; options: any }> = [];
    const api = async (method: string, pathname: string, options: any = {}) => {
      calls.push({ method, pathname, options });
      return answer;
    };
    const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text), raw: (text: string) => out.push(text) };
    const code = await run(argv, api, io);
    return { code, out: out.join('\n'), err: err.join('\n'), calls };
  };

  it('lists the requests of an action with the ids the other commands take', () => {
    const text = formatPageReport(
      report({
        staticRequests: 14,
        dialogs: [{ type: 'alert', message: 'hi' }],
        requests: [
          { id: '1796398543898-47111914738978', resource: 'Fetch', method: 'POST', url: 'https://shop.example/api/items', status: 200, type: 'application/json', responseSize: 2500, severity: 'low' },
          { resource: 'XHR', method: 'GET', url: 'https://shop.example/api/me', status: 200 },
        ],
      }),
    );
    expect(text.split('\n')).toEqual([
      'page: Products - https://shop.example/products',
      'dialog: alert "hi" (accepted)',
      'requests (2, 14 static not listed):',
      '  14738978 200 POST https://shop.example/api/items  [fetch, application/json, 2.5kB, finding:low]',
      '  (cached) 200 GET  https://shop.example/api/me  [xhr]',
    ]);
    expect(formatPageReport(report({ staticRequests: 3, stillLoading: true }))).toContain('requests: none but 3 static');
  });

  it('prints a snapshot one element a line', () => {
    const text = formatSnapshot({
      title: 'Shop',
      url: 'https://shop.example/',
      more: 4,
      frames: 1,
      items: [
        { kind: 'heading', level: 2, name: 'Products' },
        { ref: 'e1', kind: 'link', name: 'Cart', href: '/cart' },
        { ref: 'e2', kind: 'input', type: 'text', name: 'Search', field: 'q', placeholder: 'Find', value: 'lamp' },
        { ref: 'e3', kind: 'select', name: 'Sort', value: 'Name', options: ['Price', 'Name'] },
        { ref: 'e4', kind: 'input', type: 'checkbox', name: 'In stock', checked: false },
        { ref: 'e5', kind: 'button', name: 'Go', disabled: true },
        { kind: 'text', name: 'Free delivery.' },
      ],
    });
    expect(text.split('\n').slice(0, 9)).toEqual([
      'Shop',
      'https://shop.example/',
      '## Products',
      '[e1] link "Cart" -> /cart',
      '[e2] input text "Search" name=q placeholder="Find" value="lamp"',
      '[e3] select "Sort" value="Name" options: Price | Name',
      '[e4] input checkbox "In stock" unchecked',
      '[e5] button "Go" (disabled)',
      '  Free delivery.',
    ]);
    expect(text).toContain('… 4 more');
    expect(text).toContain('1 frame on this page');
  });

  it('reads --field as name, selector and attribute', () => {
    expect(parseFieldSpec('price=.price')).toEqual({ name: 'price', selector: '.price' });
    expect(parseFieldSpec('link=a.more@href')).toEqual({ name: 'link', selector: 'a.more', attr: 'href' });
    expect(parseFieldSpec('id=@data-id')).toEqual({ name: 'id', attr: 'data-id' });
    expect(parseFieldSpec('all=')).toEqual({ name: 'all' });
    expect(parseFieldSpec('x=a[href*="@"]')).toEqual({ name: 'x', selector: 'a[href*="@"]' });
    expect(() => parseFieldSpec('.price')).toThrow(CliError);
  });

  it('prints proposed rows as arguments that can be pasted', () => {
    const text = formatLists([{ selector: '#results > li.item', count: 24, sample: 'Lamp 12.99', fields: [{ selector: 'h3', sample: 'Lamp' }, { selector: 'a', attr: 'href', sample: 'https://shop.example/p/1' }] }]);
    expect(text.split('\n').slice(0, 3)).toEqual([`'#results > li.item'  24 rows, the first: "Lamp 12.99"`, `    'f1=h3'  "Lamp"`, `    'f2=a@href'  "https://shop.example/p/1"`]);
  });

  it('sends an extraction and prints the rows alone on stdout', async () => {
    const answer = report({ result: { count: 24, rows: [{ name: 'Lamp', price: '12.99' }] } });
    const { code, out, err, calls } = await cli(['page', 'extract', 'li.item', '--field', 'name=h3', '--field', 'price=.price', '--limit', '1', '--timeout', '5'], answer);
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      pathname: '/page',
      options: { body: { action: 'extract', selector: 'li.item', fields: [{ name: 'name', selector: 'h3' }, { name: 'price', selector: '.price' }], limit: 1, timeoutMs: 5000 } },
    });
    expect(JSON.parse(out)).toEqual([{ name: 'Lamp', price: '12.99' }]);
    expect(err).toBe('1 row of 24.');
  });

  it('prints what an action did and what it caused', async () => {
    const { out, calls } = await cli(['page', 'fill', 'e4', '{{secret:3}}', '--enter'], report({ result: { filled: 'input "Password"' } }));
    expect(calls[0].options.body).toEqual({ action: 'fill', target: 'e4', text: '{{secret:3}}', enter: true });
    expect(out.split('\n')).toEqual(['Filled input "Password".', 'page: Products - https://shop.example/products', 'requests: none']);
    await expect(cli(['page', 'fill', 'e4'], report())).rejects.toMatchObject({ exitCode: EXIT_USAGE });
    await expect(cli(['page', 'fly'], report())).rejects.toMatchObject({ exitCode: EXIT_USAGE });
  });

  it('says where a text was found, and fails when it is nowhere', async () => {
    const match = { id: '1796398543898-47111914738978', time: null, kind: 'http', method: 'POST', status: 200, url: 'https://shop.example/graphql', type: 'application/json', requestSize: 0, responseSize: 2500, durationMs: 12 };
    const found = await cli(['find', '12.99', 'host:shop.example'], { scanned: 30, more: 0, matches: [{ ...match, where: 'response', paths: ['$.items[3].price'], morePaths: 2, snippet: '' }] });
    expect(found.calls[0]).toMatchObject({ pathname: '/find', options: { query: { text: '12.99', filter: 'host:shop.example' } } });
    expect(found.out.split('\n')[1]).toBe('    response: $.items[3].price (+2 more)');
    expect(found.code).toBe(0);
    const missing = await cli(['find', 'nothing'], { scanned: 30, more: 0, matches: [] });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('is in none of the 30 requests read');
  });
});
