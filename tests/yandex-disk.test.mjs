import test from 'node:test';
import assert from 'node:assert/strict';
import yadisk from '../storage-yandex.js';

function resp(status, value, isText) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => isText ? String(value) : JSON.stringify(value),
  };
}

test('PKCE: verifier и challenge по RFC 7636', async () => {
  const known = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(known));
  assert.equal(yadisk.toBase64Url(new Uint8Array(digest)), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  const pair = await yadisk.pkcePair();
  assert.ok(pair.verifier.length >= 43);
  assert.ok(pair.challenge.length >= 43);
  assert.equal(pair.method, 'S256');
  assert.notEqual(pair.verifier, pair.challenge);
});

test('ссылка на вход содержит PKCE, state и адрес возврата', async () => {
  const url = new URL(yadisk.buildAuthUrl({
    clientId: 'client-123', redirectUri: 'http://127.0.0.1:8766/prototype/',
    state: 'st', challenge: 'ch',
  }));
  assert.equal(url.origin + url.pathname, 'https://oauth.yandex.ru/authorize');
  assert.equal(url.searchParams.get('client_id'), 'client-123');
  assert.equal(url.searchParams.get('code_challenge'), 'ch');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('state'), 'st');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:8766/prototype/');
});

test('обмен кода: уходит form-encoded и не требует client_secret при PKCE', async () => {
  let seen;
  const fake = async (url, init) => {
    seen = { url, init };
    return resp(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 });
  };
  const got = await yadisk.exchangeCode({ clientId: 'cid', code: 'code-1', verifier: 'ver-1',
    redirectUri: 'http://localhost/p', fetchImpl: fake });
  assert.equal(got.access_token, 'access-1');
  assert.equal(seen.url, yadisk.TOKEN_URL);
  assert.equal(seen.init.method, 'POST');
  const body = new URLSearchParams(seen.init.body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code_verifier'), 'ver-1');
  assert.equal(body.get('client_id'), 'cid');
  assert.equal(body.has('client_secret'), false);
});

test('клиент читает JSON библиотеки из папки приложения', async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/resources/download')) {
      assert.ok(decodeURIComponent(String(url)).includes('app:/library.json'));
      return resp(200, { href: 'https://downloader.test/file.json', method: 'GET' });
    }
    if (String(url) === 'https://downloader.test/file.json') {
      return resp(200, '{"hello":"мир"}', true);
    }
    throw new Error('неожиданный запрос ' + url);
  };
  const client = new yadisk.YaDiskClient({ token: 'tok', fetchImpl: fake });
  const raw = await client.pullLibrary();
  assert.equal(raw, '{"hello":"мир"}');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.headers.Authorization, 'OAuth tok');
  assert.equal(calls[0].init.headers.Accept, 'application/json');
});

test('отсутствующий файл — это null, а не ошибка', async () => {
  const fake = async () => resp(404, { description: 'Не найден' });
  const client = new yadisk.YaDiskClient({ token: 'tok', fetchImpl: fake });
  assert.equal(await client.pullLibrary(), null);
  assert.equal(await client.fileExists('app:/library.json'), false);
});

test('клиент загружает JSON через выданную upload-ссылку', async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/resources/upload')) {
      assert.ok(String(url).includes('overwrite=true'));
      return resp(200, { href: 'https://uploader.test/put', method: 'PUT' });
    }
    if (String(url) === 'https://uploader.test/put') {
      assert.equal(init.method, 'PUT');
      assert.equal(init.body, '{"ok":1}');
      assert.ok(init.headers['Content-Type'].includes('application/json'));
      return resp(204, '', true);
    }
    throw new Error('неожиданный запрос ' + url);
  };
  const client = new yadisk.YaDiskClient({ token: 'tok', fetchImpl: fake });
  await client.pushLibrary('{"ok":1}');
  assert.equal(calls.length, 2);
});

test('при 401 токен обновляется и запрос повторяется', async () => {
  let refreshed = false, apiCalls = 0;
  const fake = async (url, init) => {
    if (String(url) === yadisk.TOKEN_URL) {
      refreshed = true;
      return resp(200, { access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 });
    }
    if (String(url).startsWith('https://cloud-api.yandex.net/')) {
      apiCalls++;
      if (!refreshed) return resp(401, { description: 'истёк' });
      assert.equal(init.headers.Authorization, 'OAuth new-token');
      return resp(200, { login: 'test-user' });
    }
    throw new Error('неожиданный запрос ' + url);
  };
  const saved = [];
  const client = new yadisk.YaDiskClient({ token: 'old', refreshToken: 'old-refresh', clientId: 'cid',
    fetchImpl: fake, onTokens: t => saved.push(t) });
  const info = await client.info();
  assert.equal(info.login, 'test-user');
  assert.equal(refreshed, true);
  assert.equal(apiCalls, 2);
  assert.equal(saved.at(-1).access_token, 'new-token');
});
