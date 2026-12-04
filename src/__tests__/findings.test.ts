import { describe, expect, it } from 'vitest';
import {
  analyzeEntry,
  collectIssues,
  decodeJwt,
  getEntryMaxSeverity,
  issuesToMarkdown,
  pathTemplate,
  redact,
} from '../utils/findings';
import { matchesFilter, parseFilter } from '../utils/filter';
import { sortEntries } from '../utils/columns';
import type { ProxyEntry } from '../types';

let nextId = 0;
const entry = (overrides: Partial<ProxyEntry> = {}): ProxyEntry => ({
  id: `e${(nextId += 1)}`,
  method: 'GET',
  status: 200,
  protocol: 'https:',
  host: 'app.example.com',
  path: '/api/data',
  query: '',
  requestHeaders: {},
  responseHeaders: { 'content-type': 'application/json' },
  ...overrides,
});

const html = (overrides: Partial<ProxyEntry> = {}) =>
  entry({
    path: '/',
    responseHeaders: {
      'content-type': 'text/html; charset=utf-8',
      'strict-transport-security': 'max-age=31536000',
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
    },
    responseBody: '<html><body>Hello</body></html>',
    ...overrides,
  });

const base64Url = (value: unknown) =>
  btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const jwt = (header: object, payload: object, signature = 'c2lnbmF0dXJl') =>
  `${base64Url(header)}.${base64Url(payload)}.${signature}`;

const checkIds = (candidate: ProxyEntry) => analyzeEntry(candidate).map((finding) => finding.checkId);

describe('findings: traffic that was not seen', () => {
  const refused = (overrides: Partial<ProxyEntry> = {}) =>
    entry({ kind: 'tls', state: 'failed', failure: 'tls-cert-rejected', method: 'CONNECT', path: '', status: undefined, responseHeaders: {}, ...overrides });

  it('flags hosts whose TLS the client refused, since no other check could run on them', () => {
    const findings = analyzeEntry(refused({ tlsAttempts: 4 }));
    expect(findings.map((finding) => finding.checkId)).toEqual(['tls-not-decrypted']);
    expect(findings[0].evidence).toBe('certificate rejected by the client, 4 handshakes');
    expect(checkIds(refused({ failure: 'tls-dropped' }))).toEqual(['tls-not-decrypted']);
    expect(getEntryMaxSeverity(refused())).toBe('info');
    expect(matchesFilter(refused(), parseFilter('finding:transport'))).toBe(true);
  });

  it('groups them by host', () => {
    const issues = collectIssues([refused({ host: 'pinned.example.com' }), refused({ host: 'pinned.example.com' }), refused({ host: 'other.example.com' })]);
    expect(issues.map((issue) => [issue.check.id, issue.host, issue.occurrences.length])).toEqual([
      ['tls-not-decrypted', 'other.example.com', 1],
      ['tls-not-decrypted', 'pinned.example.com', 2],
    ]);
  });

  it('does not blame the client for other handshake failures', () => {
    expect(checkIds(refused({ failure: 'tls-error' }))).toEqual([]);
  });

  it('does not judge the server on a response Hermes made up', () => {
    const made = { status: 502, responseBody: 'Error: getaddrinfo ENOTFOUND api.example.com\n    at GetAddrInfoReqWrap.onlookup (node:dns:120:26)' };
    expect(checkIds(entry(made))).toContain('server-error');
    expect(checkIds(entry({ ...made, state: 'failed', failure: 'upstream' }))).toEqual([]);
    // What the client sent is still checked.
    expect(
      checkIds(entry({ ...made, state: 'failed', failure: 'upstream', protocol: 'http:', requestHeaders: { authorization: 'Bearer abc' } })),
    ).toEqual(['cleartext-credentials']);
  });
});

describe('findings: baseline', () => {
  it('reports nothing for a well-configured page and an anonymous API call', () => {
    expect(checkIds(html())).toEqual([]);
    expect(checkIds(entry())).toEqual([]);
  });

  it('ignores the Hermes landing page', () => {
    expect(checkIds(entry({ host: 'hermes.proxy', protocol: 'http:', requestHeaders: { authorization: 'Bearer x' } }))).toEqual(
      [],
    );
  });
});

describe('findings: transport', () => {
  it('flags credentials over HTTP but not on loopback', () => {
    const leaky = entry({ protocol: 'http:', requestHeaders: { authorization: 'Bearer abc', cookie: 'sessionid=1; theme=dark' } });
    const finding = analyzeEntry(leaky).find((item) => item.checkId === 'cleartext-credentials');
    expect(finding?.evidence).toBe('Authorization: Bearer …; session cookie sessionid');
    expect(checkIds({ ...leaky, host: 'localhost:3000' })).not.toContain('cleartext-credentials');
  });

  it('flags password fields posted over HTTP', () => {
    expect(checkIds(entry({ protocol: 'http:', method: 'POST', requestBody: 'user=bob&password=hunter2' }))).toContain(
      'cleartext-credentials',
    );
  });

  it('flags mixed content and Basic auth', () => {
    expect(checkIds(entry({ protocol: 'http:', referrer: 'https://app.example.com/page' }))).toContain('mixed-content');
    const basic = analyzeEntry(entry({ requestHeaders: { authorization: `Basic ${btoa('admin:secret')}` } }));
    expect(basic).toEqual([expect.objectContaining({ checkId: 'basic-auth', evidence: 'user "admin"' })]);
  });
});

describe('findings: cookies', () => {
  it('flags session cookies missing Secure, HttpOnly and SameSite', () => {
    const findings = analyzeEntry(entry({ responseHeaders: { 'set-cookie': ['sessionid=abcdef1234567890; Path=/'] } }));
    expect(findings.map((finding) => [finding.checkId, finding.subject])).toEqual([
      ['cookie-missing-secure', 'sessionid'],
      ['cookie-missing-httponly', 'sessionid'],
      ['cookie-weak-samesite', 'sessionid'],
    ]);
    expect(findings[0].evidence).not.toContain('abcdef1234567890');
  });

  it('accepts hardened, non-session, CSRF and deletion cookies', () => {
    const headers = {
      'set-cookie': [
        'sid=1234567890abc; Secure; HttpOnly; SameSite=Lax',
        'theme=dark; Path=/',
        'auth_token=; Max-Age=0',
      ],
    };
    expect(checkIds(entry({ responseHeaders: headers }))).toEqual([]);
    expect(
      checkIds(entry({ responseHeaders: { 'set-cookie': 'csrf_token=abc123def456; Secure; SameSite=Strict' } })),
    ).toEqual([]);
  });

  it('splits Set-Cookie values joined by HAR import without breaking on Expires dates', () => {
    const joined =
      'a=1; Expires=Wed, 21 Oct 2099 07:28:00 GMT, auth=xyz123456789; Expires=Thu, 22 Oct 2099 07:28:00 GMT; Secure; HttpOnly';
    const findings = analyzeEntry(entry({ responseHeaders: { 'set-cookie': joined } }));
    expect(findings.map((finding) => [finding.checkId, finding.subject])).toEqual([['cookie-weak-samesite', 'auth']]);
  });
});

describe('findings: CORS', () => {
  it('flags the null origin and credentialed cross-origin access', () => {
    expect(checkIds(entry({ responseHeaders: { 'access-control-allow-origin': 'null' } }))).toEqual(['cors-null-origin']);
    expect(
      checkIds(
        entry({
          responseHeaders: {
            'access-control-allow-origin': 'https://evil.example',
            'access-control-allow-credentials': 'true',
          },
        }),
      ),
    ).toEqual(['cors-credentialed-origin']);
  });

  it('ignores wildcards, same-origin and uncredentialed access', () => {
    expect(checkIds(entry({ responseHeaders: { 'access-control-allow-origin': '*' } }))).toEqual([]);
    expect(
      checkIds(
        entry({
          responseHeaders: {
            'access-control-allow-origin': 'https://app.example.com',
            'access-control-allow-credentials': 'true',
          },
        }),
      ),
    ).toEqual([]);
    expect(checkIds(entry({ responseHeaders: { 'access-control-allow-origin': 'https://other.example' } }))).toEqual([]);
  });
});

describe('findings: security headers', () => {
  it('flags missing headers on HTML documents only', () => {
    const bare = { 'content-type': 'text/html' };
    expect(checkIds(html({ responseHeaders: bare }))).toEqual([
      'missing-hsts',
      'missing-csp',
      'missing-clickjacking-protection',
      'missing-nosniff',
    ]);
    expect(checkIds(entry({ responseHeaders: { 'content-type': 'application/json' } }))).toEqual([]);
    expect(checkIds(html({ status: 404, responseHeaders: bare }))).toEqual([]);
  });

  it("flags unsafe CSP script sources unless a nonce neutralises 'unsafe-inline'", () => {
    const withCsp = (csp: string) =>
      html({
        responseHeaders: {
          'content-type': 'text/html',
          'strict-transport-security': 'max-age=1',
          'x-frame-options': 'DENY',
          'x-content-type-options': 'nosniff',
          'content-security-policy': csp,
        },
      });
    expect(checkIds(withCsp("script-src 'self' 'unsafe-inline'"))).toEqual(['weak-csp']);
    expect(checkIds(withCsp("default-src *"))).toEqual(['weak-csp']);
    expect(checkIds(withCsp("script-src 'self' 'unsafe-inline' 'nonce-abc'"))).toEqual([]);
    expect(checkIds(withCsp("img-src 'self'"))).toEqual(['weak-csp']);
  });
});

describe('findings: secrets and tokens', () => {
  it('finds well-known secrets and redacts them', () => {
    const findings = analyzeEntry(
      entry({ responseBody: 'const cfg = {"aws": "AKIAABCDEFGHIJKLMNOP", "maps": "AIzaSyA1234567890abcdefghijklmnopqrstuv"}' }),
    );
    expect(findings.map((finding) => [finding.checkId, finding.subject])).toEqual([
      ['secret-exposed', 'AWS access key'],
      ['google-api-key', 'Google API key'],
    ]);
    expect(findings[0].evidence).toBe('AWS access key in response: AKIAAB…MNOP');
  });

  it('finds hard-coded credentials but not form labels', () => {
    expect(checkIds(entry({ responseBody: 'var config = { api_key: "k3y-Abc12345" };' }))).toEqual(['hardcoded-credential']);
    expect(checkIds(entry({ responseBody: '{"password": "Password"}' }))).toEqual([]);
  });

  it('does not scan binary responses', () => {
    expect(checkIds(entry({ responseHeaders: { 'content-type': 'image/png' }, responseBody: 'AKIAABCDEFGHIJKLMNOP' }))).toEqual(
      [],
    );
  });

  it('flags tokens and passwords in the URL', () => {
    const findings = analyzeEntry(entry({ query: '?access_token=abcdefghijklmnop&page=2' }));
    expect(findings).toEqual([
      expect.objectContaining({ checkId: 'token-in-url', subject: 'access_token', evidence: 'access_token=abcdef…mnop' }),
    ]);
  });

  it('decodes JWTs and flags alg none, missing expiry and long lifetimes', () => {
    const unsigned = jwt({ alg: 'none' }, { sub: '1', iss: 'auth.example.com' }, '');
    expect(decodeJwt(unsigned)?.payload.sub).toBe('1');
    expect(checkIds(entry({ requestHeaders: { authorization: `Bearer ${unsigned}` } }))).toEqual([
      'jwt-alg-none',
      'jwt-no-expiry',
    ]);

    const longLived = jwt({ alg: 'HS256' }, { iat: 1_700_000_000, exp: 1_700_000_000 + 30 * 86400 });
    const findings = analyzeEntry(entry({ requestHeaders: { cookie: `jwt=${longLived}` } }));
    expect(findings).toEqual([expect.objectContaining({ checkId: 'jwt-long-lived' })]);
    expect(findings[0].evidence).toContain('valid 30d');

    const shortLived = jwt({ alg: 'RS256' }, { iat: 1_700_000_000, exp: 1_700_003_600 });
    expect(checkIds(entry({ requestHeaders: { authorization: `Bearer ${shortLived}` } }))).toEqual([]);
  });
});

describe('findings: disclosure', () => {
  it('flags SQL errors and stack traces in responses', () => {
    expect(
      checkIds(entry({ status: 500, responseBody: 'Error: You have an error in your SQL syntax near \'\'\' at line 1' })),
    ).toEqual(['sql-error', 'server-error']);
    expect(
      checkIds(entry({ responseBody: 'Traceback (most recent call last):\n  File "app.py", line 3' })),
    ).toEqual(['stack-trace']);
    expect(
      checkIds(entry({ responseBody: 'java.lang.NullPointerException\n\tat com.acme.Api.get(Api.java:42)' })),
    ).toEqual(['stack-trace']);
  });

  it('flags version headers', () => {
    const findings = analyzeEntry(entry({ responseHeaders: { server: 'nginx/1.18.0', 'x-powered-by': 'Express' } }));
    expect(findings.map((finding) => finding.subject)).toEqual(['server: nginx/1.18.0', 'x-powered-by: Express']);
    expect(checkIds(entry({ responseHeaders: { server: 'cloudflare' } }))).toEqual([]);
  });

  it('flags sensitive files, but not HTML soft 404s', () => {
    expect(checkIds(entry({ path: '/.env', responseHeaders: { 'content-type': 'text/plain' } }))).toEqual(['sensitive-file']);
    expect(checkIds(entry({ path: '/.git/HEAD', responseHeaders: {} }))).toEqual(['sensitive-file']);
    expect(checkIds(html({ path: '/.env' }))).toEqual([]);
    expect(checkIds(entry({ path: '/.env', status: 404, responseHeaders: { 'content-type': 'text/plain' } }))).toEqual([]);
  });

  it('flags directory listings and source maps', () => {
    expect(checkIds(html({ path: '/files/', responseBody: '<html><title>Index of /files</title>' }))).toEqual([
      'directory-listing',
    ]);
    expect(
      checkIds(
        entry({
          path: '/app.js',
          responseHeaders: { 'content-type': 'application/javascript' },
          responseBody: 'console.log(1);\n//# sourceMappingURL=app.js.map',
        }),
      ),
    ).toEqual(['source-map']);
  });
});

describe('findings: attack surface', () => {
  it('flags unescaped and escaped reflections in HTML', () => {
    expect(
      checkIds(html({ query: '?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E', responseBody: '<p>Results for <script>alert(1)</script></p>' })),
    ).toEqual(['xss-unescaped-reflection']);
    expect(checkIds(html({ query: '?q=shoes', responseBody: '<p>Results for shoes</p>' }))).toEqual(['reflected-input']);
    expect(checkIds(html({ query: '?q=true&n=12345', responseBody: '<p>true 12345</p>' }))).toEqual([]);
  });

  it('flags redirects to a URL taken from the query', () => {
    const findings = analyzeEntry(
      entry({
        status: 302,
        query: '?next=https%3A%2F%2Fevil.example%2F',
        responseHeaders: { location: 'https://evil.example/' },
      }),
    );
    expect(findings).toEqual([expect.objectContaining({ checkId: 'open-redirect', subject: 'next' })]);
  });

  it('groups authenticated requests by object ID into IDOR candidates', () => {
    const auth = { authorization: 'Bearer abc' };
    const first = entry({ path: '/api/users/42/orders', requestHeaders: auth });
    const second = entry({ path: '/api/users/43/orders', requestHeaders: auth });
    const anonymous = entry({ path: '/api/users/44/orders' });
    const byQuery = entry({ path: '/api/invoice', query: '?invoice_id=9', requestHeaders: auth });
    const issues = collectIssues([first, second, anonymous, byQuery]).filter((issue) => issue.check.id === 'idor-candidate');
    expect(issues.map((issue) => [issue.subject, issue.occurrences.length])).toEqual([
      ['GET /api/users/{id}/orders', 2],
      ['GET /api/invoice?invoice_id={id}', 1],
    ]);
  });

  it('flags admin and API documentation endpoints, and server errors', () => {
    expect(checkIds(entry({ path: '/admin/users' }))).toEqual(['interesting-endpoint']);
    expect(checkIds(entry({ path: '/v3/api-docs' }))).toEqual(['interesting-endpoint']);
    expect(checkIds(entry({ path: '/administrative-units' }))).toEqual([]);
    expect(checkIds(entry({ status: 503 }))).toEqual(['server-error']);
  });

  it('templates numeric, UUID and hex path segments', () => {
    expect(pathTemplate('/a/12/b/123e4567-e89b-12d3-a456-426614174000/c/deadbeefdeadbeef00')).toBe(
      '/a/{id}/b/{uuid}/c/{hex}',
    );
  });
});

describe('findings: grouping, filters and report', () => {
  const cookieHeaders = { 'set-cookie': ['session=abcdefghijklmnop; Path=/'] };
  const traffic = [
    entry({ host: 'a.example.com', responseHeaders: cookieHeaders }),
    entry({ host: 'a.example.com:443', responseHeaders: cookieHeaders }),
    entry({ host: 'b.example.com', responseHeaders: { 'access-control-allow-origin': 'null' } }),
    entry({ host: 'c.example.com' }),
  ];

  it('groups by check, host (without port) and subject, most severe first', () => {
    const issues = collectIssues(traffic);
    expect(issues.map((issue) => [issue.check.id, issue.host, issue.occurrences.length])).toEqual([
      ['cors-null-origin', 'b.example.com', 1],
      ['cookie-missing-httponly', 'a.example.com', 2],
      ['cookie-missing-secure', 'a.example.com', 2],
      ['cookie-weak-samesite', 'a.example.com', 2],
    ]);
  });

  it('supports finding: and severity: filter terms', () => {
    const ids = (filter: string) =>
      traffic.filter((candidate) => matchesFilter(candidate, parseFilter(filter))).map((candidate) => candidate.host);
    expect(ids('finding:any')).toEqual(['a.example.com', 'a.example.com:443', 'b.example.com']);
    expect(ids('finding:cors')).toEqual(['b.example.com']);
    expect(ids('f:cookie-missing-secure')).toEqual(['a.example.com', 'a.example.com:443']);
    expect(ids('severity:high')).toEqual(['b.example.com']);
    expect(ids('sev:medium')).toEqual(['a.example.com', 'a.example.com:443', 'b.example.com']);
    expect(ids('-finding:any')).toEqual(['c.example.com']);
    expect(ids('severity:bogus')).toEqual([]);
  });

  it('sorts by risk and exposes the worst severity per entry', () => {
    expect(getEntryMaxSeverity(traffic[0])).toBe('medium');
    expect(getEntryMaxSeverity(traffic[3])).toBeNull();
    const sorted = sortEntries(traffic, { key: 'risk', direction: 'desc' });
    expect(sorted.map((candidate) => candidate.host)).toEqual([
      'b.example.com',
      'a.example.com',
      'a.example.com:443',
      'c.example.com',
    ]);
  });

  it('renders a Markdown report grouped by severity', () => {
    const report = issuesToMarkdown(collectIssues(traffic));
    expect(report).toContain('## High (1)');
    expect(report).toContain('### CORS allows the "null" origin — b.example.com');
    expect(report).toContain('## Medium (2)');
    expect(report).toContain('- `GET https://a.example.com/api/data` — Set-Cookie: session=abcdef…mnop; Path=/');
  });

  it('redacts short and long secrets', () => {
    expect(redact('short')).toBe('sh…');
    expect(redact('abcdefghijklmnopqrstuvwxyz')).toBe('abcdef…wxyz');
  });
});
