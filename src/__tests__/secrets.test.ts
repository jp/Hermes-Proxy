// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createRedactor,
  createSecretVault,
  hasPlaceholder,
  learnSecrets,
  nameSensitivity,
  type Redactor,
  type SecretVault,
} from '../../electron/src/main/secrets';
import { buildEntry } from '../../electron/src/main/entries';
import { getEntryFindings } from '../utils/findings';

// Synthetic values in the shapes real ones have.
const SESSION = 'f3a9c1d27b6e4f80a1b2c3d4e5f60718';
const API_TOKEN = 'tok_9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwiaXNzIjoiYWNtZSJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

let vault: SecretVault;
let redactor: Redactor;

beforeEach(() => {
  vault = createSecretVault();
  redactor = createRedactor(vault);
});

describe('which names hold secrets', () => {
  it.each([
    'password', 'new_password', 'userPassword', 'passwd', 'pwd', 'client_secret', 'secretKey', 'private_key', 'otp',
    'X-Vault-Secret', 'passphrase',
  ])('takes any value of %s', (name) => {
    expect(nameSensitivity(name)).toBe('strict');
  });

  it.each([
    'token', 'access_token', 'id_token', 'refreshToken', 'x-api-key', 'apiKey', 'api_key', 'APIKey', 'x-auth-token',
    'authorization', 'csrfmiddlewaretoken', 'authenticity_token', 'session', 'sid', 'PHPSESSID', 'signature',
    'X-Amz-Signature', 'jwt', 'X-Amz-Security-Token', 'SAMLResponse', 'secret_id',
  ])('takes token-like values of %s', (name) => {
    expect(nameSensitivity(name)).toBe('soft');
  });

  it.each(['key', 'code', 'x-functions-key', 'session_id', 'ocp-apim-subscription-key'])(
    'takes only generated-looking values of %s',
    (name) => {
      expect(nameSensitivity(name)).toBe('weak');
    },
  );

  it.each([
    'token_type', 'expires_in', 'password_hint', 'token_endpoint', 'has_password', 'public_key', 'key_id', 'kid',
    'username', 'author', 'authority', 'client_id', 'keyboard', 'monkey', 'id', 'passwordPolicy', 'session_expires_at',
    'show_token', 'content-type', 'x-request-id',
  ])('leaves %s alone', (name) => {
    expect(nameSensitivity(name)).toBe('none');
  });
});

describe('headers', () => {
  it('hides credentials and keeps their scheme', () => {
    const shown = redactor.headers({
      authorization: `Bearer ${API_TOKEN}`,
      'proxy-authorization': 'Basic dXNlcjpodW50ZXIy',
      'x-api-key': 'short',
      accept: 'application/json',
    });
    expect(shown).toEqual({
      authorization: 'Bearer {{secret:1}}',
      'proxy-authorization': 'Basic {{secret:2}}',
      'x-api-key': '{{secret:3}}',
      accept: 'application/json',
    });
    expect(Array.from(redactor.values)).toEqual([API_TOKEN, 'dXNlcjpodW50ZXIy', 'short']);
  });

  it('hides the copies of Authorization that gateways add', () => {
    const shown = redactor.headers({ 'x-authorization': 'Bearer short-one', 'X-Forwarded-Authorization': `Bearer ${API_TOKEN}` });
    expect(shown).toEqual({ 'x-authorization': 'Bearer {{secret:1}}', 'X-Forwarded-Authorization': 'Bearer {{secret:2}}' });
  });

  it('hides everything after the scheme of a signed request', () => {
    const shown = redactor.headers({
      Authorization: 'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261204/us-east-1/s3/aws4_request, Signature=abc123',
    });
    expect(shown.Authorization).toBe('AWS4-HMAC-SHA256 {{secret:1}}');
  });

  it('hides cookie values but not their names, and leaves short settings readable', () => {
    const shown = redactor.headers({ cookie: `session=${SESSION}; theme=dark; lang=en-US; cart=a1b2c3d4e5` });
    expect(shown.cookie).toBe('session={{secret:1}}; theme=dark; lang=en-US; cart={{secret:2}}');
  });

  it('hides a short cookie value when its name says it is a credential', () => {
    expect(redactor.headers({ cookie: 'token=abc; page=2' }).cookie).toBe('token=abc; page=2');
    expect(redactor.headers({ cookie: 'password=abc; page=2' }).cookie).toBe('password={{secret:1}}; page=2');
  });

  it('keeps the attributes of a Set-Cookie, one header or several', () => {
    const shown = redactor.headers({
      'set-cookie': [`sid=${SESSION}; Path=/; HttpOnly; SameSite=Lax`, 'theme=dark; Path=/', 'sid=; Max-Age=0'],
    });
    expect(shown['set-cookie']).toEqual(['sid={{secret:1}}; Path=/; HttpOnly; SameSite=Lax', 'theme=dark; Path=/', 'sid=; Max-Age=0']);
  });

  it('gives a cookie the same placeholder when it is set and when it is sent', () => {
    const set = redactor.headers({ 'set-cookie': `sid=${SESSION}; Secure` });
    const sent = redactor.headers({ cookie: `sid=${SESSION}` });
    expect(set['set-cookie']).toBe('sid={{secret:1}}; Secure');
    expect(sent.cookie).toBe('sid={{secret:1}}');
  });

  it('hides headers named like credentials', () => {
    const shown = redactor.headers({
      'x-csrf-token': 'abcdef123456',
      'x-shopify-access-token': 'shpat_0123456789abcdef',
      'x-functions-key': 'Zm9vYmFyMTIzNDU2Nzg5MGFiY2RlZg==',
      'private-token': 'glpat-abcdefgh12345678',
    });
    expect(Object.values(shown)).toEqual(['{{secret:1}}', '{{secret:2}}', '{{secret:3}}', '{{secret:4}}']);
  });

  it('leaves alone headers that only sound like credentials', () => {
    const headers = {
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'sec-websocket-accept': 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'authorization, x-api-key',
      'www-authenticate': 'Bearer realm="api", error="invalid_token"',
      'idempotency-key': '0d5c2a9e-7b1f-4c3d-9e8a-2f6b4d1c0a9e',
      'x-request-id': '0d5c2a9e-7b1f-4c3d-9e8a-2f6b4d1c0a9e',
      'content-security-policy': "default-src 'self'; script-src 'nonce-abc123'",
      'x-key': 'short',
      etag: 'W/"5e1f-abc123"',
    };
    expect(redactor.headers(headers)).toEqual(headers);
    expect(redactor.values.size).toBe(0);
  });

  it('hides tokens in the URL of a redirect', () => {
    const shown = redactor.headers({ location: `https://app.example.com/callback?code=${API_TOKEN}&state=xyz` });
    expect(shown.location).toBe('https://app.example.com/callback?code={{secret:1}}&state=xyz');
  });

  it('finds a token in a header that is not about credentials', () => {
    expect(redactor.headers({ 'x-debug': `user token is ${JWT}` })['x-debug']).toBe('user token is {{secret:1}}');
  });
});

describe('URLs', () => {
  it('hides the password, credential parameters and tokens in the fragment', () => {
    const shown = redactor.url(
      `https://deploy:hunter2@git.example.com/repo?access_token=${API_TOKEN}&page=2&password=p%40ss+word#id_token=${JWT}&state=1`,
    );
    expect(shown).toBe('https://deploy:{{secret:1}}@git.example.com/repo?access_token={{secret:2}}&page=2&password={{secret:3}}#id_token={{secret:4}}&state=1');
    // The values are kept decoded: that is what the same secret looks like in a header or a body.
    expect(Array.from(redactor.values)).toEqual(['hunter2', API_TOKEN, 'p@ss word', JWT]);
  });

  it('leaves ordinary parameters alone, including short codes and keys', () => {
    const url = 'https://shop.example.com/search?q=red+shoes&code=FR&key=name&sort=price&session=1&token_type=bearer';
    expect(redactor.url(url)).toBe(url);
  });

  it('does not take names and settings for secrets', () => {
    // Keys and codes that name something, and words where a token could be.
    const body = JSON.stringify({
      flags: [{ key: 'enable-new-checkout-v2', code: 'homepage_banner_title_2024' }],
      fetch: { credentials: 'same-origin', auth: 'required', session: 'anonymous', token: 'undefined' },
      i18n: { key: 'userProfileSettingsPanelTitle' },
    });
    expect(redactor.body(body, 'application/json')).toBe(body);
    expect(redactor.headers({ 'x-auth-mode': 'optional', 'x-session-kind': 'anonymous' })).toEqual({
      'x-auth-mode': 'optional',
      'x-session-kind': 'anonymous',
    });
    expect(redactor.values.size).toBe(0);
  });

  it('hides a generated key or code', () => {
    expect(redactor.url('https://maps.example.com/tiles?key=AIzaSyD4e5F6g7H8i9J0kLmNoPqRsTuVwXyZ012')).toBe(
      'https://maps.example.com/tiles?key={{secret:1}}',
    );
    expect(redactor.query('?code=4%2F0AX4XfWhN9a8b7c6d5e4f3g2h1&x=1')).toBe('?code={{secret:2}}&x=1');
  });

  it('finds a token used as a path segment', () => {
    expect(redactor.url(`https://example.com/reset/${JWT}/confirm`)).toBe('https://example.com/reset/{{secret:1}}/confirm');
  });
});

describe('bodies', () => {
  it('hides credential fields of JSON without touching anything else', () => {
    const body = `{
  "user": "ada",
  "password": "correct horse \\"battery\\" staple",
  "profile": { "accessToken": "${API_TOKEN}", "token_type": "Bearer", "expires_in": 3600 },
  "otp": 123456,
  "items": [1, 2, 3],
  "note": "token expired"
}`;
    expect(redactor.body(body, 'application/json')).toBe(`{
  "user": "ada",
  "password": "{{secret:1}}",
  "profile": { "accessToken": "{{secret:2}}", "token_type": "Bearer", "expires_in": 3600 },
  "otp": "{{secret:3}}",
  "items": [1, 2, 3],
  "note": "token expired"
}`);
    expect(Array.from(redactor.values)).toEqual(['correct horse "battery" staple', API_TOKEN, '123456']);
  });

  it('returns a body without secrets exactly as it is', () => {
    const body = '{"a": 1.0, "big": 12345678901234567890, "key": "name", "list": ["x", ":", "y"], "code": 200}';
    expect(redactor.body(body, 'application/json')).toBe(body);
    expect(redactor.values.size).toBe(0);
  });

  it('hides a secret cut off by the capture limit', () => {
    expect(redactor.body(`{"id": 7, "refresh_token": "${API_TOKEN.slice(0, 20)}`, 'application/json')).toBe(
      '{"id": 7, "refresh_token": "{{secret:1}}',
    );
  });

  it('reads cookie and authorization values that a server echoes back', () => {
    const body = JSON.stringify({ headers: { Cookie: `sid=${SESSION}; theme=dark`, Authorization: `Bearer ${API_TOKEN}` } });
    expect(redactor.body(body, 'application/json')).toBe(
      '{"headers":{"Cookie":"sid={{secret:1}}; theme=dark","Authorization":"Bearer {{secret:2}}"}}',
    );
  });

  it('hides credential fields of a form, with or without a content type', () => {
    const body = `username=ada&password=p%40ss&csrf_token=${API_TOKEN}&remember=on`;
    const expected = 'username=ada&password={{secret:1}}&csrf_token={{secret:2}}&remember=on';
    expect(redactor.body(body, 'application/x-www-form-urlencoded; charset=UTF-8')).toBe(expected);
    expect(createRedactor(createSecretVault()).body(body)).toBe(expected);
  });

  it('hides credential fields of a multipart form, not its files', () => {
    const body = [
      '--xyz',
      'Content-Disposition: form-data; name="password"',
      '',
      'hunter2',
      '--xyz',
      'Content-Disposition: form-data; name="avatar"; filename="password.txt"',
      'Content-Type: text/plain',
      '',
      'not a secret',
      '--xyz--',
    ].join('\r\n');
    const shown = redactor.body(body, 'multipart/form-data; boundary=xyz');
    expect(shown).toContain('name="password"\r\n\r\n{{secret:1}}\r\n--xyz');
    expect(shown).toContain('not a secret');
    expect(redactor.values.size).toBe(1);
  });

  it('hides credential elements of XML', () => {
    const body = `<soap:Envelope><wsse:Username>ada</wsse:Username><wsse:Password Type="text">hunter2</wsse:Password><Total>12</Total></soap:Envelope>`;
    expect(redactor.body(body, 'text/xml')).toBe(
      '<soap:Envelope><wsse:Username>ada</wsse:Username><wsse:Password Type="text">{{secret:1}}</wsse:Password><Total>12</Total></soap:Envelope>',
    );
  });

  it('hides the CSRF token a page carries in a hidden field or a meta tag', () => {
    const body = `<html><head><meta name="csrf-token" content="${API_TOKEN}"><meta name="viewport" content="width=device-width"></head>
<body><form><input type="hidden" name="authenticity_token" value='${SESSION}'><input name="q" value="shoes"><code>npm install</code></form></body></html>`;
    expect(redactor.body(body, 'text/html; charset=utf-8')).toBe(`<html><head><meta name="csrf-token" content="{{secret:1}}"><meta name="viewport" content="width=device-width"></head>
<body><form><input type="hidden" name="authenticity_token" value='{{secret:2}}'><input name="q" value="shoes"><code>npm install</code></form></body></html>`);
  });

  it('hides JSON state and assigned literals inside a page or a script', () => {
    const body = `<script>window.__STATE__ = {"user":{"apiKey":"${API_TOKEN}"}}; const cfg = { client_secret: 'q1w2e3r4t5y6' };</script>`;
    expect(redactor.body(body, 'text/html')).toBe(
      `<script>window.__STATE__ = {"user":{"apiKey":"{{secret:1}}"}}; const cfg = { client_secret: '{{secret:2}}' };</script>`,
    );
  });

  it('finds well-known token formats in any text', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7\n-----END RSA PRIVATE KEY-----';
    const body = `aws AKIAIOSFODNN7EXAMPLE gh ghp_${'a1B2'.repeat(9)} jwt ${JWT}\n${pem}\ncurl -H "Authorization: Bearer ${API_TOKEN}" https://ci:s3cr3t@build.example.com/`;
    expect(redactor.body(body, 'text/plain')).toBe(
      'aws {{secret:3}} gh {{secret:4}} jwt {{secret:1}}\n{{secret:2}}\ncurl -H "Authorization: Bearer {{secret:5}}" https://ci:{{secret:6}}@build.example.com/',
    );
  });

  it('does not take prose for credentials', () => {
    const body = 'Basic troubleshooting-and-configuration steps. Bearer instruments are negotiable. password reset: see the docs.';
    expect(redactor.body(body, 'text/plain')).toBe(body);
  });

  it('is done once: hiding what is already hidden changes nothing', () => {
    const once = redactor.body(`{"password":"hunter2","token":"${API_TOKEN}"}`, 'application/json');
    expect(redactor.body(once, 'application/json')).toBe(once);
    expect(redactor.headers({ authorization: 'Bearer {{secret:2}}' }).authorization).toBe('Bearer {{secret:2}}');
    expect(vault.size).toBe(2);
  });
});

describe('the vault', () => {
  it('gives a value the same placeholder everywhere', () => {
    const login = redactor.body(`{"access_token":"${API_TOKEN}"}`, 'application/json');
    const call = redactor.headers({ authorization: `Bearer ${API_TOKEN}` });
    expect(login).toBe('{"access_token":"{{secret:1}}"}');
    expect(call.authorization).toBe('Bearer {{secret:1}}');
  });

  it('hides a known secret wherever it turns up, under any name', () => {
    redactor.headers({ authorization: `Bearer ${API_TOKEN}` });
    const other = createRedactor(vault);
    expect(other.body(`{"debug":{"t":"${API_TOKEN}","n":3}}`, 'application/json')).toBe('{"debug":{"t":"{{secret:1}}","n":3}}');
    expect(other.text(`GET /export?file=${API_TOKEN}.csv`)).toBe('GET /export?file={{secret:1}}.csv');
    expect(Array.from(other.values)).toEqual([API_TOKEN]);
  });

  it('does not hunt short or ordinary values across the capture', () => {
    redactor.body('{"password":"1234","secret":"Europe/Paris-timezone"}', 'application/json');
    expect(vault.size).toBe(2);
    expect(createRedactor(vault).text('order 1234 shipped to Europe/Paris-timezone')).toBe('order 1234 shipped to Europe/Paris-timezone');
  });

  it('puts values back, adapted to where they land', () => {
    redactor.body('{"password":"p@ss \\"word\\""}', 'application/json');
    expect(vault.resolve('pw={{secret:1}}').text).toBe('pw=p@ss "word"');
    expect(vault.resolve('pw={{secret:1}}', encodeURIComponent).text).toBe('pw=p%40ss%20%22word%22');
    expect(vault.resolve('{{secret:1}} and {{secret:9}} and {{secret:9}}')).toEqual({
      text: 'p@ss "word" and {{secret:9}} and {{secret:9}}',
      unknown: ['{{secret:9}}'],
    });
  });

  it('never gives an old placeholder a new meaning after forgetting', () => {
    expect(vault.placeholderFor('first-secret')).toBe('{{secret:1}}');
    vault.forget();
    expect(vault.size).toBe(0);
    expect(vault.resolve('{{secret:1}}').unknown).toEqual(['{{secret:1}}']);
    expect(vault.placeholderFor('second-secret')).toBe('{{secret:2}}');
    expect(createRedactor(vault).text(`nothing known: ${API_TOKEN}`)).toBe(`nothing known: ${API_TOKEN}`);
  });

  it('recognises placeholders', () => {
    expect(hasPlaceholder('Bearer {{secret:12}}')).toBe(true);
    expect(hasPlaceholder('Bearer {{secret}} {{ secret:1 }}')).toBe(false);
  });

  it('stays fast on a large body with many known secrets', () => {
    for (let index = 0; index < 3000; index += 1) vault.placeholderFor(`known-secret-value-${index}-${'x'.repeat(8)}`);
    const body = `${'{"name":"value","list":[1,2,3],"text":"lorem ipsum dolor sit amet"},'.repeat(40_000)}"t":"known-secret-value-2999-xxxxxxxx"`;
    const started = Date.now();
    const shown = redactor.body(body, 'application/json');
    expect(shown.endsWith('"t":"{{secret:3000}}"')).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('finds the longest known value at each position, however many values there are', () => {
    // Values that overlap and contain one another, added in batches of all sizes, checked against
    // the plain way: at each position, the longest value that starts there.
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = (alphabet: string, length: number) =>
      Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join('');
    const values: string[] = [];
    for (let round = 0; round < 6; round += 1) {
      while (values.length < [1, 63, 64, 65, 200, 333][round]) {
        const value = `${pick('ab12', 14 + Math.floor(random() * 6))}a1`;
        values.push(value);
        vault.placeholderFor(value);
      }
      const byLength = [...new Set(values)].sort((a, b) => b.length - a.length);
      for (let sample = 0; sample < 20; sample += 1) {
        const text = Array.from({ length: 12 }, () => (random() < 0.5 ? byLength[Math.floor(random() * byLength.length)] : pick('ab12 ', 9))).join('');
        let expected = '';
        for (let position = 0; position < text.length; ) {
          const value = byLength.find((candidate) => text.startsWith(candidate, position));
          expected += value ? vault.placeholderFor(value) : text[position];
          position += value ? value.length : 1;
        }
        expect(vault.scrub(text)).toBe(expected);
      }
    }
  });

  it('stays fast when a server plants many long secrets that look alike', () => {
    // Compared at each position, these took minutes on a few hundred kilobytes.
    for (let index = 0; index < 200; index += 1) vault.placeholderFor(`${'a'.repeat(3000)}${index}Z`);
    const started = performance.now();
    expect(vault.scrub('a'.repeat(500_000))).toBe('a'.repeat(500_000));
    const nearHits = `${'a'.repeat(3000)}7Y`.repeat(150);
    expect(vault.scrub(nearHits)).toBe(nearHits);
    expect(vault.scrub(`x${'a'.repeat(3000)}7Zx`)).toBe('x{{secret:8}}x');
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('crafted bodies', () => {
  it('still finds what the patterns are for', () => {
    const encrypted = '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B2C\n\nMIIEowIBAAKCAQEA7\n-----END RSA PRIVATE KEY-----';
    expect(redactor.text(`key:\n${encrypted}\nend`)).toBe('key:\n{{secret:1}}\nend');
    expect(redactor.text('clone git+ssh://ci:s3cr3t-pass@git.example.com/repo')).toBe('clone git+ssh://ci:{{secret:2}}@git.example.com/repo');
    expect(redactor.text(`token (${JWT})`)).toBe('token ({{secret:3}})');
    const part = ['--b', 'Content-Disposition: form-data; name="password"', 'Content-Type: text/plain', 'Content-Transfer-Encoding: 8bit', '', 'hunter2', '--b--'].join('\r\n');
    expect(redactor.body(part, 'multipart/form-data; boundary=b')).toContain('8bit\r\n\r\n{{secret:4}}\r\n');
    expect(redactor.body(`<input type="hidden"\n  name="csrf_token" value="${SESSION}">`, 'text/html')).toBe(
      '<input type="hidden"\n  name="csrf_token" value="{{secret:5}}">',
    );
  });

  it('reads a crafted body in a time that follows its size', () => {
    // Before, each of these took seconds to minutes at this size.
    const bodies: Array<[string, string]> = [
      ['Content-Disposition: form-data; name="a"\n'.repeat(8_000), 'multipart/form-data; boundary=x'],
      ['-----BEGIN PRIVATE KEY-----\n'.repeat(12_000), 'text/plain'],
      ['eyJa-'.repeat(60_000), 'application/json'],
      ['a-'.repeat(150_000), 'text/plain'],
      ['<meta '.repeat(50_000), 'text/html'],
    ];
    const started = performance.now();
    for (const [body, type] of bodies) expect(redactor.body(body, type)).toBe(body);
    expect(redactor.url(`https://example.com/${'a.'.repeat(100_000)}`)).toBe(`https://example.com/${'a.'.repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('entries', () => {
  const exchange = () =>
    buildEntry({
      id: 'e1',
      state: 'complete',
      target: new URL(`https://api.example.com/v1/login?api_key=${API_TOKEN}`),
      request: {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `sid=${SESSION}`, referer: `https://app.example.com/?token=${API_TOKEN}` },
      },
      requestBody: Buffer.from('{"user":"ada","password":"hunter2"}'),
      status: 200,
      responseHeaders: { 'content-type': 'application/json', 'set-cookie': [`sid=${SESSION}; Path=/`] },
      responseBody: Buffer.from(`{"jwt":"${JWT}","user":{"name":"ada"}}`),
      requestStartAt: 1,
      responseEndAt: 2,
    });

  it('gives a copy that is safe to show and leaves the original intact', () => {
    const entry = exchange();
    const original = JSON.stringify(entry);
    const shown = redactor.entry(entry);
    expect(JSON.stringify(entry)).toBe(original);
    const text = JSON.stringify(shown);
    for (const secret of [API_TOKEN, SESSION, JWT, 'hunter2']) expect(text).not.toContain(secret);
    expect(shown.query).toBe('?api_key={{secret:1}}');
    expect(shown.url).toBe('https://api.example.com/v1/login?api_key={{secret:1}}');
    expect(shown.requestHeaders.cookie).toBe('sid={{secret:2}}');
    expect(shown.requestHeaders.referer).toBe('https://app.example.com/?token={{secret:1}}');
    expect(shown.responseHeaders['set-cookie']).toEqual(['sid={{secret:2}}; Path=/']);
    expect(shown.requestBody).toBe('{"user":"ada","password":"{{secret:3}}"}');
    expect(shown.responseBody).toBe('{"jwt":"{{secret:4}}","user":{"name":"ada"}}');
    expect(redactor.values.size).toBe(4);
    // Everything else is as captured.
    expect(shown).toMatchObject({ id: 'e1', method: 'POST', status: 200, host: 'api.example.com', path: '/v1/login' });
  });

  it('hides text WebSocket messages and leaves binary ones', () => {
    const entry = {
      ...exchange(),
      kind: 'websocket' as const,
      webSocketMessages: [
        { direction: 'sent', timestamp: 1, size: 60, isBinary: false, content: `{"type":"auth","token":"${API_TOKEN}"}` },
        { direction: 'received', timestamp: 2, size: 4, isBinary: true, content: 'AAEC' },
      ],
    };
    const shown = redactor.entry(entry as any);
    expect(shown.webSocketMessages!.map((message) => message.content)).toEqual(['{"type":"auth","token":"{{secret:1}}"}', 'AAEC']);
  });

  it('replaces the partly shown secret of a finding', () => {
    const entry = exchange();
    redactor.entry(entry);
    const cookieFinding = getEntryFindings(entry as any).find((finding) => finding.checkId === 'cookie-missing-secure')!;
    expect(cookieFinding.evidence).toContain('f3a9c1…0718');
    expect(redactor.evidence(cookieFinding.evidence)).toBe('Set-Cookie: sid={{secret:2}}; Path=/');
    const tokenFinding = getEntryFindings(entry as any).find((finding) => finding.checkId === 'token-in-url')!;
    expect(redactor.evidence(tokenFinding.evidence)).toBe('api_key={{secret:1}}');
  });

  it('learns the credentials of a capture from headers and URLs alone', () => {
    const entry = exchange();
    learnSecrets([entry], vault);
    // Numbered in the order read: request headers, response headers, then the URL.
    expect(vault.resolve('{{secret:1}} {{secret:2}}').text).toBe(`${SESSION} ${API_TOKEN}`);
    // Bodies are not read here.
    expect(vault.size).toBe(2);
    // An entry is only read once.
    learnSecrets([entry], vault);
    expect(vault.size).toBe(2);
    expect(createRedactor(vault).body(`<p>your key: ${API_TOKEN}</p>`, 'text/html')).toBe('<p>your key: {{secret:2}}</p>');
  });
});
