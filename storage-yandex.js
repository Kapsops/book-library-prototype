/* Тонкая обёртка над REST API Яндекс Диска для прототипа.
   Храним только один JSON-файл и читаемую копию .md в папке приложения.
   Токены не печатаем и не кладём в этот файл. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.YandexDiskAdapter = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var API_BASE = 'https://cloud-api.yandex.net/v1/disk';
  var AUTHORIZE = 'https://oauth.yandex.ru/authorize';
  var TOKEN_URL = 'https://oauth.yandex.ru/token';
  var LIBRARY_PATH = 'app:/library.json';
  var MARKDOWN_PATH = 'app:/Библиотека.md';

  function toBase64Url(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function pkcePair() {
    var raw = new Uint8Array(32);
    crypto.getRandomValues(raw);
    var verifier = toBase64Url(raw);
    var digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return { verifier: verifier, challenge: toBase64Url(new Uint8Array(digest)), method: 'S256' };
  }

  function randomState() {
    var raw = new Uint8Array(16);
    crypto.getRandomValues(raw);
    return toBase64Url(raw);
  }

  function buildAuthUrl(opts) {
    var u = new URL(AUTHORIZE);
    var p = u.searchParams;
    p.set('response_type', 'code');
    p.set('client_id', opts.clientId);
    p.set('redirect_uri', opts.redirectUri);
    p.set('state', opts.state);
    p.set('code_challenge', opts.challenge);
    p.set('code_challenge_method', opts.method || 'S256');
    return u.toString();
  }

  async function tokenRequest(params, fetchImpl) {
    var r = await (fetchImpl || fetch)(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });
    var text = await r.text();
    var data = null;
    try { data = JSON.parse(text); } catch (e) {}
    if (!r.ok || !data || !data.access_token) {
      var msg = data && (data.error_description || data.error) || ('Яндекс OAuth ответил ' + r.status);
      throw new Error(msg);
    }
    data.expiresAt = data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : 0;
    return data;
  }

  async function exchangeCode(opts) {
    var fetchImpl = opts.fetchImpl || fetch;
    return tokenRequest({
      grant_type: 'authorization_code',
      code: opts.code,
      client_id: opts.clientId,
      redirect_uri: opts.redirectUri,
      code_verifier: opts.verifier,
    }, fetchImpl);
  }

  async function refreshAccessToken(opts) {
    var fetchImpl = opts.fetchImpl || fetch;
    var params = {
      grant_type: 'refresh_token',
      refresh_token: opts.refreshToken,
      client_id: opts.clientId,
    };
    if (opts.clientSecret) params.client_secret = opts.clientSecret;
    return tokenRequest(params, fetchImpl);
  }

  function errorText(text) {
    try {
      var j = JSON.parse(text);
      return j.description || j.message || j.error || text;
    } catch (e) { return text; }
  }

  class YaDiskError extends Error {
    constructor(message, status) { super(message); this.name = 'YaDiskError'; this.status = status; }
  }

  class YaDiskClient {
    constructor(opts) {
      opts = opts || {};
      this.token = opts.token || '';
      this.refreshToken = opts.refreshToken || '';
      this.clientId = opts.clientId || '';
      this.expiresAt = opts.expiresAt || 0;
      this.fetchImpl = opts.fetchImpl || ((url, init) => fetch(url, init));
      this.onTokens = opts.onTokens || null;
      this._refreshing = null;
    }

    _headers(extra) {
      return Object.assign({ 'Authorization': 'OAuth ' + this.token, 'Accept': 'application/json' }, extra || {});
    }

    _setAuthHeader(init) {
      if (init && init.headers) init.headers.Authorization = 'OAuth ' + this.token;
    }

    async _request(url, init) {
      this._setAuthHeader(init);
      if (this.expiresAt && Date.now() > this.expiresAt - 60000) await this.refreshIfPossible();
      this._setAuthHeader(init);
      var res = await this.fetchImpl(url, init);
      if (res.status === 401 && this.refreshToken && !this._refreshing) {
        await this.refreshIfPossible();
        this._setAuthHeader(init);
        res = await this.fetchImpl(url, init);
      }
      return res;
    }

    async refreshIfPossible() {
      if (!this.refreshToken) return;
      if (!this._refreshing) {
        this._refreshing = refreshAccessToken({
          refreshToken: this.refreshToken, clientId: this.clientId, fetchImpl: this.fetchImpl,
        }).then((j) => {
          this.token = j.access_token;
          if (j.refresh_token) this.refreshToken = j.refresh_token;
          this.expiresAt = j.expiresAt || this.expiresAt;
          if (this.onTokens) this.onTokens({ access_token: this.token, refresh_token: this.refreshToken, expires_at: this.expiresAt });
        }).finally(() => { this._refreshing = null; });
      }
      await this._refreshing;
    }

    async api(path, opts) {
      opts = opts || {};
      var url = new URL(API_BASE + path);
      var params = opts.params || {};
      Object.keys(params).forEach(function (k) { if (params[k] !== undefined && params[k] !== null) url.searchParams.set(k, String(params[k])); });
      var init = { method: opts.method || 'GET', headers: this._headers(opts.body ? { 'Content-Type': 'application/json' } : null) };
      if (opts.body !== undefined) init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      var r = await this._request(url.toString(), init);
      var text = await r.text();
      if (r.status === 404 && opts.allow404) return null;
      if (!r.ok) throw new YaDiskError(errorText(text) || ('Яндекс Диск ответил ' + r.status), r.status);
      if (!text) return {};
      return JSON.parse(text);
    }

    async info() {
      return this.api('');
    }

    async fileExists(path) {
      var r = await this.api('/resources', { params: { path: path }, allow404: true });
      return !!r;
    }

    async downloadText(path) {
      var meta = await this.api('/resources/download', { params: { path: path }, allow404: true });
      if (!meta) return null;
      var r = await this.fetchImpl(meta.href, { headers: { 'Accept': '*/*' } });
      if (!r.ok) throw new YaDiskError('Не удалось скачать ' + path + ': ' + r.status, r.status);
      return r.text();
    }

    async uploadText(path, text, contentType) {
      var meta = await this.api('/resources/upload', { params: { path: path, overwrite: 'true' } });
      var r = await this.fetchImpl(meta.href, {
        method: meta.method || 'PUT',
        headers: { 'Content-Type': contentType || 'application/json; charset=utf-8' },
        body: text,
      });
      if (!r.ok) {
        var err = '';
        try { err = await r.text(); } catch (e) {}
        throw new YaDiskError('Не удалось загрузить ' + path + ': ' + (errorText(err) || r.status), r.status);
      }
      return true;
    }

    async pullLibrary() {
      var raw = await this.downloadText(LIBRARY_PATH);
      if (!raw) return null;
      return raw;
    }

    async pushLibrary(encodedEnvelope) {
      return this.uploadText(LIBRARY_PATH, encodedEnvelope, 'application/json; charset=utf-8');
    }

    async pushMarkdown(markdown) {
      return this.uploadText(MARKDOWN_PATH, markdown, 'text/markdown; charset=utf-8');
    }
  }

  return {
    AUTHORIZE: AUTHORIZE,
    TOKEN_URL: TOKEN_URL,
    LIBRARY_PATH: LIBRARY_PATH,
    MARKDOWN_PATH: MARKDOWN_PATH,
    buildAuthUrl: buildAuthUrl,
    pkcePair: pkcePair,
    randomState: randomState,
    toBase64Url: toBase64Url,
    exchangeCode: exchangeCode,
    refreshAccessToken: refreshAccessToken,
    YaDiskClient: YaDiskClient,
    YaDiskError: YaDiskError,
  };
});