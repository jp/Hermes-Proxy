import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import RequestEditorWindow from '../features/traffic/RequestEditorWindow';

const buildElectronApi = (overrides = {}) => ({
  getHistory: () => Promise.resolve([]),
  getCaCertificate: () => Promise.resolve({ caCertPath: '' }),
  getProxyPort: () => Promise.resolve(8000),
  getRules: () => Promise.resolve([]),
  setRules: () => Promise.resolve([]),
  onProxyEntry: () => () => {},
  onCaReady: () => () => {},
  onProxyPortReady: () => () => {},
  onClearTraffic: () => () => {},
  onAddRule: () => () => {},
  onRulesUpdated: () => () => {},
  ...overrides,
});

describe('App rules UI', () => {
  beforeEach(() => {
    window.electronAPI = buildElectronApi();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows rules tab and adds a rule card', async () => {
    render(<App />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^rules$/i }));
    await user.click(screen.getByRole('button', { name: /add rule/i }));

    expect(screen.getByDisplayValue('New rule')).toBeInTheDocument();
    expect(document.querySelector('.rule-action-select')).toBeInTheDocument();
  });

  it('reveals action-specific fields', async () => {
    render(<App />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^rules$/i }));
    await user.click(screen.getByRole('button', { name: /add rule/i }));

    const actionSelect = document.querySelector('.rule-action-select');
    await user.selectOptions(actionSelect, 'delay');
    expect(screen.getByLabelText(/wait/i)).toBeInTheDocument();

    await user.selectOptions(actionSelect, 'overrideHeaders');
    await user.click(screen.getByTitle(/add override header/i));
    expect(screen.getAllByPlaceholderText(/header name/i).length).toBeGreaterThan(0);

    await user.selectOptions(actionSelect, 'overrideResponse');
    expect(screen.getByLabelText(/status code/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/response body/i)).toBeInTheDocument();
  });
});

describe('App traffic actions', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders traffic table from history', async () => {
    const entry = {
      id: 'entry-1',
      method: 'GET',
      status: 200,
      protocol: 'http:',
      host: 'localhost:9090',
      path: '/',
      query: '',
      requestHeaders: { accept: '*/*' },
      responseHeaders: {},
      requestBody: '',
      responseBody: '',
      requestHttpVersion: 'HTTP/1.1',
      responseHttpVersion: 'HTTP/1.1',
    };
    window.electronAPI = buildElectronApi({
      getHistory: () => Promise.resolve([entry]),
    });

    render(<App />);

    expect(await screen.findByText('localhost:9090')).toBeInTheDocument();
    expect(screen.getByText('/')).toBeInTheDocument();
  });

  it('fires HAR export/import actions', async () => {
    const exportAllHar = vi.fn();
    const importHar = vi.fn();
    window.electronAPI = buildElectronApi({ exportAllHar, importHar });

    render(<App />);
    const user = userEvent.setup();

    await user.click(screen.getByLabelText(/export all traffic as har/i));
    expect(exportAllHar).toHaveBeenCalledTimes(1);

    await user.click(screen.getByLabelText(/import har file/i));
    expect(importHar).toHaveBeenCalledTimes(1);
  });

  it('replays a selected request', async () => {
    const repeatRequest = vi.fn();
    const entry = {
      id: 'entry-2',
      method: 'POST',
      status: 201,
      protocol: 'http:',
      host: 'localhost:9090',
      path: '/orders',
      query: '',
      requestHeaders: { 'titi': 'toto' },
      responseHeaders: {},
      requestBody: '',
      responseBody: '',
      requestHttpVersion: 'HTTP/1.1',
      responseHttpVersion: 'HTTP/1.1',
    };
    window.electronAPI = buildElectronApi({
      getHistory: () => Promise.resolve([entry]),
      repeatRequest,
    });

    render(<App />);
    const user = userEvent.setup();

    await screen.findByText('/orders');
    await user.click(screen.getByLabelText(/repeat request/i));

    expect(repeatRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: 'entry-2',
        url: 'http://localhost:9090/orders',
        headers: [{ name: 'titi', value: 'toto' }],
      })
    );
  });

  it('replays with edited url and headers', async () => {
    const repeatRequest = vi.fn();
    const entry = {
      id: 'entry-4',
      method: 'PUT',
      status: 204,
      protocol: 'http:',
      host: 'api.local',
      path: '/items',
      query: '',
      requestHeaders: { 'titi': 'toto' },
      responseHeaders: {},
      requestBody: '',
      responseBody: '',
      requestHttpVersion: 'HTTP/1.1',
      responseHttpVersion: 'HTTP/1.1',
    };
    window.electronAPI = buildElectronApi({
      getHistory: () => Promise.resolve([entry]),
      repeatRequest,
    });

    render(<App />);
    const user = userEvent.setup();

    await screen.findByText('/items');
    await user.click(screen.getByText('/items'));

    const urlInput = screen.getByDisplayValue('http://api.local/items');
    await user.clear(urlInput);
    await user.type(urlInput, 'http://api.local/items/42');

    const headerValueInput = document.querySelector('.header-value-input');
    await user.clear(headerValueInput);
    await user.type(headerValueInput, 'updated');

    await user.click(screen.getByLabelText(/repeat request/i));

    expect(repeatRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: 'entry-4',
        url: 'http://api.local/items/42',
        headers: [{ name: 'titi', value: 'updated' }],
      })
    );
  });

  it('filters traffic rows by input', async () => {
    const entries = [
      {
        id: 'entry-1',
        method: 'GET',
        status: 200,
        protocol: 'http:',
        host: 'api.local',
        path: '/alpha',
        query: '',
        requestHeaders: {},
        responseHeaders: {},
        requestBody: '',
        responseBody: '',
        requestHttpVersion: 'HTTP/1.1',
        responseHttpVersion: 'HTTP/1.1',
      },
      {
        id: 'entry-2',
        method: 'POST',
        status: 201,
        protocol: 'http:',
        host: 'api.local',
        path: '/beta',
        query: '',
        requestHeaders: {},
        responseHeaders: {},
        requestBody: '',
        responseBody: '',
        requestHttpVersion: 'HTTP/1.1',
        responseHttpVersion: 'HTTP/1.1',
      },
    ];
    window.electronAPI = buildElectronApi({
      getHistory: () => Promise.resolve(entries),
    });

    render(<App />);
    await screen.findByText('/alpha');

    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Filter traffic'), 'beta');

    await waitFor(() => expect(screen.queryByText('/alpha')).not.toBeInTheDocument());
    expect(screen.getByText('/beta')).toBeInTheDocument();
  });

  it('saves response body for a selected entry', async () => {
    const saveResponseBody = vi.fn();
    const entry = {
      id: 'entry-3',
      method: 'GET',
      status: 200,
      protocol: 'http:',
      host: 'localhost:9090',
      path: '/page',
      query: '',
      requestHeaders: {},
      responseHeaders: { 'content-type': 'text/plain' },
      requestBody: '',
      responseBody: 'hello',
      requestHttpVersion: 'HTTP/1.1',
      responseHttpVersion: 'HTTP/1.1',
    };
    window.electronAPI = buildElectronApi({
      getHistory: () => Promise.resolve([entry]),
      saveResponseBody,
    });

    render(<App />);
    const user = userEvent.setup();

    await screen.findByText('/page');
    await user.click(screen.getByText('/page'));

    const bodyTabs = screen.getAllByRole('tab', { name: 'Body' });
    await user.click(bodyTabs[1]);

    await user.click(screen.getByTitle(/save this body as file/i));
    expect(saveResponseBody).toHaveBeenCalledWith(
      expect.objectContaining({
        body: 'hello',
        defaultPath: 'response-body.txt',
      })
    );
  });

  it('keeps selected request and response detail views when selecting another row', async () => {
    const entries = [
      {
        id: 'entry-1',
        method: 'GET',
        status: 200,
        protocol: 'http:',
        host: 'api.local',
        path: '/alpha',
        query: '?first=1',
        requestHeaders: {},
        responseHeaders: {},
        requestBody: '',
        responseBody: '',
        requestHttpVersion: 'HTTP/1.1',
        responseHttpVersion: 'HTTP/1.1',
      },
      {
        id: 'entry-2',
        method: 'POST',
        status: 201,
        protocol: 'http:',
        host: 'api.local',
        path: '/beta',
        query: '?second=2',
        requestHeaders: {},
        responseHeaders: {},
        requestBody: '',
        responseBody: '',
        requestHttpVersion: 'HTTP/1.1',
        responseHttpVersion: 'HTTP/1.1',
      },
    ];
    window.electronAPI = buildElectronApi({
      getHistory: () => Promise.resolve(entries),
    });

    render(<App />);
    const user = userEvent.setup();

    await screen.findByText('/alpha');
    const requestQueryTab = screen.getByRole('tab', { name: 'Query' });
    const responseSummaryTab = screen.getAllByRole('tab', { name: 'Summary' })[1];

    await user.click(requestQueryTab);
    await user.click(responseSummaryTab);
    await user.click(screen.getByText('/beta'));

    expect(requestQueryTab).toHaveClass('active');
    expect(responseSummaryTab).toHaveClass('active');
    expect(screen.getByText('second')).toBeInTheDocument();
  });

  it('navigates traffic rows with up and down arrow keys', async () => {
    const entries = [
      {
        id: 'entry-2',
        method: 'POST',
        status: 201,
        protocol: 'http:',
        host: 'api.local',
        path: '/beta',
        query: '?second=2',
        requestHeaders: {},
        responseHeaders: {},
        requestBody: '',
        responseBody: '',
        requestHttpVersion: 'HTTP/1.1',
        responseHttpVersion: 'HTTP/1.1',
      },
      {
        id: 'entry-1',
        method: 'GET',
        status: 200,
        protocol: 'http:',
        host: 'api.local',
        path: '/alpha',
        query: '?first=1',
        requestHeaders: {},
        responseHeaders: {},
        requestBody: '',
        responseBody: '',
        requestHttpVersion: 'HTTP/1.1',
        responseHttpVersion: 'HTTP/1.1',
      },
    ];
    window.electronAPI = buildElectronApi({
      getHistory: () => Promise.resolve(entries),
    });

    render(<App />);
    const user = userEvent.setup();

    await screen.findByText('/alpha');
    await user.click(screen.getByText('/alpha'));
    await user.keyboard('{ArrowDown}');

    expect(screen.getByDisplayValue('http://api.local/beta?second=2')).toBeInTheDocument();

    await user.keyboard('{ArrowUp}');

    expect(screen.getByDisplayValue('http://api.local/alpha?first=1')).toBeInTheDocument();
  });

  it('clears traffic from the menu button', async () => {
    const clearTraffic = vi.fn();
    window.electronAPI = buildElectronApi({ clearTraffic });

    render(<App />);
    const user = userEvent.setup();
    await user.click(screen.getByLabelText(/clear traffic/i));
    expect(clearTraffic).toHaveBeenCalledTimes(1);
  });

  it('inspects a chart sub-query on single click', async () => {
    const repeatRequest = vi.fn();
    const entries = [
      {
        id: 'entry-parent',
        method: 'GET',
        status: 200,
        protocol: 'http:',
        host: 'api.local',
        path: '/root',
        query: '',
        parentId: null,
        requestHeaders: {},
        responseHeaders: {},
        requestBody: '',
        responseBody: '',
        requestHttpVersion: 'HTTP/1.1',
        responseHttpVersion: 'HTTP/1.1',
        timestamp: 1700000000000,
        requestStartAt: 1700000000000,
        timingSendMs: 8,
        timingWaitMs: 22,
        timingReceiveMs: 14,
      },
      {
        id: 'entry-child',
        method: 'GET',
        status: 201,
        protocol: 'http:',
        host: 'api.local',
        path: '/sub',
        query: '?q=1',
        parentId: 'entry-parent',
        requestHeaders: {},
        responseHeaders: {},
        requestBody: '',
        responseBody: '',
        requestHttpVersion: 'HTTP/1.1',
        responseHttpVersion: 'HTTP/1.1',
        timestamp: 1700000000001,
        requestStartAt: 1700000000001,
        timingSendMs: 4,
        timingWaitMs: 15,
        timingReceiveMs: 7,
      },
    ];
    window.electronAPI = buildElectronApi({
      getHistory: () => Promise.resolve(entries),
      repeatRequest,
    });

    render(<App />);
    const user = userEvent.setup();

    await screen.findByText('/root');
    await user.click(screen.getByRole('tab', { name: 'Chart' }));

    await user.click(screen.getByText('/sub?q=1'));

    await user.click(screen.getByLabelText(/repeat request/i));
    expect(repeatRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: 'entry-child',
        url: 'http://api.local/sub?q=1',
      })
    );
  });

  it('returns to the parent request from the chart view', async () => {
    const repeatRequest = vi.fn();
    const entries = [
      {
        id: 'entry-parent',
        method: 'GET',
        status: 200,
        protocol: 'http:',
        host: 'api.local',
        path: '/root',
        query: '',
        requestHeaders: {},
        responseHeaders: {},
        requestBody: '',
        responseBody: '',
        requestHttpVersion: 'HTTP/1.1',
        responseHttpVersion: 'HTTP/1.1',
        timestamp: 1700000000000,
        requestStartAt: 1700000000000,
        timingSendMs: 8,
        timingWaitMs: 20,
        timingReceiveMs: 12,
      },
      {
        id: 'entry-child',
        method: 'GET',
        status: 201,
        protocol: 'http:',
        host: 'api.local',
        path: '/sub',
        query: '',
        parentId: 'entry-parent',
        requestHeaders: {},
        responseHeaders: {},
        requestBody: '',
        responseBody: '',
        requestHttpVersion: 'HTTP/1.1',
        responseHttpVersion: 'HTTP/1.1',
        timestamp: 1700000000001,
        requestStartAt: 1700000000001,
        timingSendMs: 4,
        timingWaitMs: 12,
        timingReceiveMs: 6,
      },
    ];
    window.electronAPI = buildElectronApi({
      getHistory: () => Promise.resolve(entries),
      repeatRequest,
    });

    render(<App />);
    const user = userEvent.setup();

    await screen.findByText('/root');
    await user.click(screen.getByText('/sub'));
    await user.click(screen.getByRole('tab', { name: 'Chart' }));
    await user.click(screen.getByRole('button', { name: /back to parent request/i }));

    await user.click(screen.getByLabelText(/repeat request/i));
    expect(repeatRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: 'entry-parent',
        url: 'http://api.local/root',
      })
    );
  });
});

describe('App rules interactions', () => {
  afterEach(() => {
    cleanup();
  });

  it('adds a rule from the context menu event payload', async () => {
    let onAddRuleHandler;
    window.electronAPI = buildElectronApi({
      onAddRule: (cb) => {
        onAddRuleHandler = cb;
        return () => {};
      },
    });

    render(<App />);

    await waitFor(() => {
      expect(onAddRuleHandler).toBeDefined();
    });

    onAddRuleHandler({
      method: 'PUT',
      host: 'api.local',
      url: '/items',
      headers: { 'x-test': '1' },
    });

    expect(await screen.findByDisplayValue('Rule for PUT api.local')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Rules' })).toBeInTheDocument();
  });

  it('calls save/load rules actions', async () => {
    const saveRules = vi.fn();
    const loadRules = vi.fn();
    window.electronAPI = buildElectronApi({ saveRules, loadRules });

    render(<App />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: /^rules$/i }));
    await user.click(screen.getByLabelText(/save rules/i));
    await user.click(screen.getByLabelText(/load rules/i));

    expect(saveRules).toHaveBeenCalledTimes(1);
    expect(loadRules).toHaveBeenCalledTimes(1);
  });
});

describe('App findings', () => {
  const vulnerable = {
    id: 'vuln-1',
    method: 'GET',
    status: 200,
    protocol: 'https:',
    host: 'shop.example.com',
    path: '/account',
    query: '',
    requestHeaders: {},
    responseHeaders: {
      'content-type': 'application/json',
      'access-control-allow-origin': 'null',
      'set-cookie': ['session=abcdefghijklmnop; Path=/'],
    },
    requestBody: '',
    responseBody: '{}',
  };
  const clean = { ...vulnerable, id: 'clean-1', host: 'cdn.example.com', path: '/logo', responseHeaders: {} };

  beforeEach(() => {
    window.localStorage.clear();
    window.electronAPI = buildElectronApi({ getHistory: () => Promise.resolve([clean, vulnerable]) });
  });

  afterEach(() => {
    cleanup();
  });

  it('lists findings, opens the affected request and filters traffic by finding', async () => {
    render(<App />);
    const user = userEvent.setup();

    const findingsTab = await screen.findByRole('button', { name: /findings/i });
    // High and medium issues: null origin, missing Secure, missing HttpOnly.
    await waitFor(() => expect(findingsTab).toHaveTextContent('3'));
    await user.click(findingsTab);

    expect(screen.getByRole('button', { name: /high 1/i })).toBeInTheDocument();
    const issue = screen.getByRole('button', { name: /cors allows the "null" origin/i });
    await user.click(issue);
    expect(screen.getByText(/Sandboxed iframes/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /show in traffic/i }));
    expect(screen.getByPlaceholderText(/filter/i)).toHaveValue('finding:cors-null-origin host:shop.example.com');
    await waitFor(() => expect(document.querySelectorAll('tbody tr[data-entry-id]').length).toBe(1));
    expect(document.querySelector('tbody tr[data-entry-id="vuln-1"] .severity-high')).toBeInTheDocument();
  });

  it('opens a request from an occurrence and hides reviewed issues', async () => {
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /findings/i }));
    await user.click(await screen.findByRole('button', { name: /cors allows the "null" origin/i }));

    await user.click(screen.getByRole('button', { name: /mark reviewed/i }));
    expect(screen.queryByRole('button', { name: /cors allows the "null" origin/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /high 0/i })).toBeInTheDocument();

    await user.click(screen.getByLabelText(/show reviewed/i));
    await user.click(screen.getByRole('button', { name: /session cookie without secure/i }));
    await user.click(screen.getByTitle(/open this request in intercept/i));
    await waitFor(() =>
      expect(document.querySelector('tbody tr[data-entry-id="vuln-1"]')).toHaveAttribute('aria-selected', 'true'),
    );
  });
});

describe('App and the application menu', () => {
  const entry = {
    id: 'entry-menu',
    method: 'POST',
    status: 201,
    protocol: 'https:',
    host: 'api.example.com',
    path: '/orders',
    query: '',
    requestHeaders: { accept: 'application/json' },
    responseHeaders: {},
    requestBody: '',
    responseBody: '',
  };
  let runMenuCommand;
  let reportMenuState;
  let api;

  beforeEach(() => {
    window.localStorage.clear();
    reportMenuState = vi.fn();
    api = buildElectronApi({
      getHistory: () => Promise.resolve([entry]),
      repeatRequest: vi.fn(),
      exportAllHar: vi.fn(),
      importHar: vi.fn(),
      clearTraffic: vi.fn(),
      saveRules: vi.fn(),
      loadRules: vi.fn(),
      exportCaCertificate: vi.fn(),
      reportMenuState,
      onMenuCommand: (callback) => {
        runMenuCommand = (command) => act(() => callback(command));
        return () => {};
      },
    });
    window.electronAPI = api;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const lastReport = () => reportMenuState.mock.calls.at(-1)[0];

  it('tells the menu which tab is in view and what is selected', async () => {
    render(<App />);
    await screen.findByText('/orders');
    await waitFor(() =>
      expect(lastReport()).toEqual({
        activeTab: 'intercept',
        hideAssets: false,
        selectedId: 'entry-menu',
        selectedIds: ['entry-menu'],
      }),
    );

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^rules$/i }));
    expect(lastReport().activeTab).toBe('rules');
  });

  it('switches tabs on menu commands', async () => {
    render(<App />);
    await screen.findByText('/orders');
    runMenuCommand('tab:findings');
    expect(screen.getByLabelText(/search findings/i)).toBeInTheDocument();
    expect(lastReport().activeTab).toBe('findings');
    runMenuCommand('tab:setup');
    expect(lastReport().activeTab).toBe('setup');
    runMenuCommand('tab:intercept');
    expect(screen.getByText('/orders')).toBeInTheDocument();
  });

  it('puts the caret in the search field of the view in front on Find', async () => {
    render(<App />);
    await screen.findByText('/orders');
    runMenuCommand('find');
    expect(screen.getByPlaceholderText(/filter/i)).toHaveFocus();

    runMenuCommand('tab:findings');
    runMenuCommand('find');
    expect(screen.getByLabelText(/search findings/i)).toHaveFocus();

    // Rules has nothing to search: Find goes back to the traffic filter.
    runMenuCommand('tab:rules');
    runMenuCommand('find');
    expect(lastReport().activeTab).toBe('intercept');
    expect(screen.getByPlaceholderText(/filter/i)).toHaveFocus();
  });

  it('toggles Hide Assets and reports it back', async () => {
    render(<App />);
    await screen.findByText('/orders');
    runMenuCommand('toggle-hide-assets');
    expect(screen.getByRole('button', { name: /hide assets/i })).toHaveAttribute('aria-pressed', 'true');
    expect(lastReport().hideAssets).toBe(true);
    runMenuCommand('toggle-hide-assets');
    expect(lastReport().hideAssets).toBe(false);
  });

  it('replays the selected request, with its edited URL', async () => {
    render(<App />);
    await screen.findByText('/orders');
    runMenuCommand('replay');
    await waitFor(() =>
      expect(api.repeatRequest).toHaveBeenCalledWith(
        expect.objectContaining({ entryId: 'entry-menu', url: 'https://api.example.com/orders' }),
      ),
    );
  });

  it('runs the file commands through the same code as the toolbar', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<App />);
    await screen.findByText('/orders');
    runMenuCommand('export-all-har');
    runMenuCommand('import-har');
    runMenuCommand('save-rules');
    runMenuCommand('load-rules');
    runMenuCommand('export-ca');
    for (const name of ['exportAllHar', 'importHar', 'saveRules', 'loadRules', 'exportCaCertificate']) {
      expect(api[name]).toHaveBeenCalledTimes(1);
    }

    // Clearing still asks first.
    runMenuCommand('clear-traffic');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(api.clearTraffic).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    runMenuCommand('clear-traffic');
    await waitFor(() => expect(api.clearTraffic).toHaveBeenCalledTimes(1));
  });

  it('adds a rule and shows it on New Rule', async () => {
    render(<App />);
    await screen.findByText('/orders');
    runMenuCommand('new-rule');
    expect(screen.getByDisplayValue('New rule')).toBeInTheDocument();
    expect(lastReport().activeTab).toBe('rules');
  });

  it('ignores commands it does not know', async () => {
    render(<App />);
    await screen.findByText('/orders');
    expect(() => runMenuCommand('no-such-command')).not.toThrow();
  });

  it('sends the edited request from a request editor on Replay', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    window.history.replaceState({}, '', '/?mode=request-editor&entryId=entry-menu');
    try {
      render(<RequestEditorWindow />);
      await screen.findByDisplayValue('https://api.example.com/orders');
      runMenuCommand('tab:findings');
      expect(api.repeatRequest).not.toHaveBeenCalled();
      runMenuCommand('replay');
      await waitFor(() =>
        expect(api.repeatRequest).toHaveBeenCalledWith(
          expect.objectContaining({ entryId: 'entry-menu', url: 'https://api.example.com/orders', method: 'POST' }),
        ),
      );
      await waitFor(() => expect(close).toHaveBeenCalled());
    } finally {
      window.history.replaceState({}, '', '/');
    }
  });
});
