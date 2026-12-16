/* Прототип local-first для книжной библиотеки.
   Здесь — локальная копия, выбор хранилища, синхронизация и интерфейс настроек.
   Рабочая облачная библиотека этот файл не использует. */
(function () {
'use strict';

if (typeof window === 'undefined' || !window.LibSyncCore) return;

var core = window.LibSyncCore;
var YA = window.YandexDiskAdapter;

var DB_NAME = 'booklib-proto';
var STORE_NAME = 'kv';
var FOLDER_FILE = 'library.json';
var FOLDER_MD = 'Библиотека.md';
var OAUTH_PENDING_KEY = 'booklib.proto.oauth';

var P = {
  deviceId: '',
  data: null,
  base: null,
  lastRev: null,
  provider: { kind: 'device' },
  lastSyncAt: 0,
  yandex: null,
  lastError: '',
  hintShown: false,
};

var folderHandle = null;
var hooks = null;
var editEpoch = 0;
var syncTimer = null;
var syncChain = Promise.resolve();
var syncBusy = false;
var initPromise = null;
var afterLoadDone = false;
var pendingConflict = null;
var conflictDialog = null;
var oauthPending = false;
var folderPermission = 'unknown';
var statusText = '';
var statusKind = 'info';
var hintTimer = null;
var toastTimer = null;
var listenersWired = false;

/* ---------- маленькое key-value хранилище в IndexedDB ---------- */
var dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise(function (resolve, reject) {
      var rq = indexedDB.open(DB_NAME, 1);
      rq.onupgradeneeded = function () {
        var db = rq.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      rq.onsuccess = function () { resolve(rq.result); };
      rq.onerror = function () { reject(rq.error || new Error('Не открыть локальное хранилище')); };
      rq.onblocked = function () { reject(new Error('Локальное хранилище занято другой вкладкой')); };
    });
  }
  return dbPromise;
}

async function kvGet(key) {
  var db = await openDb();
  return new Promise(function (resolve, reject) {
    var tx = db.transaction(STORE_NAME, 'readonly');
    var rq = tx.objectStore(STORE_NAME).get(key);
    rq.onsuccess = function () { resolve(rq.result); };
    rq.onerror = function () { reject(rq.error || new Error('Не прочитать локальные данные')); };
  });
}

async function kvSet(key, value) {
  var db = await openDb();
  return new Promise(function (resolve, reject) {
    var tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = function () { resolve(); };
    tx.onerror = function () { reject(tx.error || new Error('Не записать локальные данные')); };
    tx.onabort = function () { reject(tx.error || new Error('Запись локальных данных отменена')); };
  });
}

function newId() {
  try { if (crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
  return String(Date.now()) + '-' + Math.random().toString(36).slice(2, 12);
}

function metaSnapshot() {
  return {
    deviceId: P.deviceId, lastRev: P.lastRev, provider: P.provider,
    lastSyncAt: P.lastSyncAt, yandex: P.yandex, lastError: P.lastError,
    hintShown: P.hintShown,
  };
}
function saveMeta() { return kvSet('meta', metaSnapshot()); }
function saveBase() { return kvSet('base', P.base); }

function providerKind() { return (P.provider && P.provider.kind) || 'device'; }
function providerName(kind) {
  kind = kind || providerKind();
  if (kind === 'folder') return folderHandle ? ('папка «' + folderHandle.name + '»') : 'папка на компьютере';
  if (kind === 'yandex') return 'Яндекс Диск';
  return 'это устройство';
}
function timeLabel(ts) {
  if (!ts) return '';
  try { return new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(new Date(ts)); }
  catch (e) { return new Date(ts).toLocaleTimeString(); }
}
function shortCounts(lib) {
  var s = (lib && Array.isArray(lib.series)) ? lib.series.length : 0;
  var b = (lib && Array.isArray(lib.series)) ? lib.series.reduce(function (n, x) { return n + ((x.books || []).length); }, 0) : 0;
  return s + ' сер. / ' + b + ' кн.';
}

/* ---------- статус и подсказки ---------- */
function setSyncStatus(text, kind) {
  statusText = text || '';
  statusKind = kind || 'info';
  var el = document.getElementById('syncStatus');
  if (el) { el.textContent = statusText; el.className = 'psync ' + statusKind; }
}

function toast(text, ms) {
  var el = document.getElementById('protoToast');
  if (!el) return;
  el.textContent = text || '';
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.classList.remove('on'); }, ms || 5000);
}

function noteSaved(text, warn) {
  var el = document.getElementById('saved');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('warn', !!warn);
  el.classList.add('on');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(function () { el.classList.remove('on'); }, 1900);
  try { if (typeof announce === 'function') announce(text); } catch (e) {}
}

/* ---------- расшифровка ошибок ---------- */
function friendlyError(e) {
  if (!e) return 'неизвестная ошибка';
  if (e.code === 'FOLDER_PERMISSION' || e.name === 'NotAllowedError') return 'Нужно разрешить доступ к папке в настройках хранения.';
  if (e.code === 'YA_AUTH' || e.status === 401) return 'Вход через Яндекс не выполнен или истёк. Открой настройки хранения и войди снова.';
  return e.message || String(e);
}

/* ---------- запуск ---------- */
async function init() {
  if (initPromise) return initPromise;
  initPromise = (async function () {
    var meta = (await kvGet('meta')) || {};
    P.deviceId = meta.deviceId || newId();
    P.lastRev = meta.lastRev || null;
    P.provider = meta.provider && meta.provider.kind ? meta.provider : { kind: 'device' };
    P.lastSyncAt = meta.lastSyncAt || 0;
    P.yandex = meta.yandex || null;
    P.lastError = meta.lastError || '';
    P.hintShown = !!meta.hintShown;
    P.data = (await kvGet('data')) || null;
    P.base = (await kvGet('base')) || null;
    folderHandle = (await kvGet('folderHandle')) || null;

    if (!P.data || !Array.isArray(P.data.series)) {
      var seed = null;
      try {
        var sr = await fetch('./seed/demo-library.json', { cache: 'no-store' });
        if (sr.ok) seed = await sr.json();
      } catch (e) {}
      if (!seed || !Array.isArray(seed.series)) seed = { series: [], recs: [], ratingScale: 5 };
      P.data = seed;
      P.base = core.clone(seed);
      P.lastRev = null;
      P.provider = { kind: 'device' };
      P.lastSyncAt = 0;
      P.lastError = '';
      P.hintShown = false;
      await kvSet('data', P.data);
      await kvSet('base', P.base);
      await saveMeta();
    }

    if (!Array.isArray(P.data.series)) P.data.series = [];
    if (!Array.isArray(P.data.recs)) P.data.recs = [];
    if (!P.base || !Array.isArray(P.base.series)) P.base = core.clone(P.data);

    if (P.provider.kind === 'folder' && !folderHandle) {
      P.provider = { kind: 'device' }; P.lastRev = null; P.lastSyncAt = 0; P.base = core.clone(P.data);
    }
    if (P.provider.kind === 'yandex' && (!P.yandex || !P.yandex.accessToken)) {
      P.provider = { kind: 'device' }; P.lastRev = null; P.lastSyncAt = 0; P.base = core.clone(P.data);
      P.lastError = 'Нужно снова войти через Яндекс, чтобы снова включить синхронизацию.';
    }

    await finishYandexCallback();
    await saveMeta();
    return P.data;
  })();
  return initPromise;
}

/* ---------- вход через Яндекс: возврат с code ---------- */
async function finishYandexCallback() {
  var q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error') && !q.has('state')) return;
  var saved = null;
  try { saved = JSON.parse(sessionStorage.getItem(OAUTH_PENDING_KEY) || 'null'); } catch (e) {}
  if (!saved || !saved.state) return;

  if (q.has('error')) {
    P.lastError = 'Яндекс не пустил: ' + (q.get('error_description') || q.get('error') || 'вход отменён');
    clearOAuthUrl();
    try { sessionStorage.removeItem(OAUTH_PENDING_KEY); } catch (e) {}
    return;
  }
  if (q.get('state') !== saved.state) return;
  var code = q.get('code');
  if (!code) return;
  try {
    var tokens = await YA.exchangeCode({
      clientId: saved.clientId, code: code, verifier: saved.verifier, redirectUri: saved.redirectUri,
    });
    P.yandex = Object.assign({}, P.yandex || {}, {
      clientId: saved.clientId, accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || '', expiresAt: tokens.expiresAt || 0,
    });
    P.lastError = '';
    oauthPending = true;
    await saveMeta();
  } catch (e) {
    P.lastError = 'Не удалось войти через Яндекс: ' + friendlyError(e);
    await saveMeta();
  }
  try { sessionStorage.removeItem(OAUTH_PENDING_KEY); } catch (e) {}
  clearOAuthUrl();
}

function clearOAuthUrl() {
  try {
    var u = new URL(location.href);
    ['code', 'state', 'error', 'error_description'].forEach(function (k) { u.searchParams.delete(k); });
    history.replaceState(null, '', u.pathname + u.search + u.hash);
  } catch (e) {}
}

function redirectUri() {
  var u = new URL(location.href);
  u.search = '';
  u.hash = '';
  return u.toString();
}

/* ---------- привязка к приложению ---------- */
function bind(appHooks) { hooks = appHooks; }
function initialData() { return P.data; }

async function saveFromApp(data) {
  editEpoch++;
  P.data = data;
  try { await kvSet('data', data); }
  catch (e) { setSyncStatus('Не удалось записать копию на устройстве: ' + friendlyError(e), 'err'); }
  if (providerKind() === 'device') {
    noteSaved('сохранено здесь', false);
  } else if (!navigator.onLine) {
    noteSaved('сохранено здесь — нет сети', true);
    setSyncStatus('Нет сети — правки сохранены на устройстве и уйдут позже.', 'warn');
  } else {
    noteSaved('сохранено здесь', false);
    scheduleSync(700);
  }
  updateStorageUi();
}

function scheduleSync(delay) {
  if (providerKind() === 'device') return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(function () {
    syncTimer = null;
    enqueueSync(false);
  }, typeof delay === 'number' ? delay : 700);
}

function enqueueSync(manual) {
  syncChain = syncChain.then(function () { return performSync(!!manual); }).catch(function (e) {
    handleSyncError(e, manual);
  });
  return syncChain;
}

/* ---------- чтение и запись выбранного хранилища ---------- */
async function readFolderEnvelope(handle) {
  var fh;
  try { fh = await handle.getFileHandle(FOLDER_FILE); }
  catch (e) { if (e && e.name === 'NotFoundError') return null; throw e; }
  var f = await fh.getFile();
  var text = await f.text();
  if (!text.trim()) return null;
  return core.readEnvelope(text);
}

async function ensureFolderAccess(handle, interactive) {
  if (!handle) throw Object.assign(new Error('Папка не выбрана'), { code: 'FOLDER_PERMISSION' });
  if (typeof handle.queryPermission === 'function') {
    var q = await handle.queryPermission({ mode: 'readwrite' });
    if (q === 'granted') { folderPermission = 'granted'; return true; }
    if (!interactive) { folderPermission = q; throw Object.assign(new Error('Нужно разрешить доступ к папке'), { code: 'FOLDER_PERMISSION' }); }
    var asked = await handle.requestPermission({ mode: 'readwrite' });
    folderPermission = asked;
    if (asked !== 'granted') throw Object.assign(new Error('Доступ к папке не разрешён'), { code: 'FOLDER_PERMISSION' });
  }
  return true;
}

async function writeFolderFile(handle, name, text) {
  var fh = await handle.getFileHandle(name, { create: true });
  var w = await fh.createWritable();
  try { await w.write(text); } finally { await w.close(); }
}

async function folderBackup(handle, previous) {
  if (!previous) return;
  try {
    var dir = await handle.getDirectoryHandle('backup', { create: true });
    var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    var name = 'library-' + stamp + '.json';
    await writeFolderFile(dir, name, JSON.stringify(previous, null, 2));
    var names = [];
    if (typeof dir.keys === 'function') {
      for await (var key of dir.keys()) if (/^library-.*\.json$/.test(key)) names.push(key);
    }
    names.sort();
    for (var i = 0; i < names.length - 5; i++) {
      try { await dir.removeEntry(names[i]); } catch (e) {}
    }
  } catch (e) { /* резервная копия — дополнительная страховка, не блокируем основную запись */ }
}

function makeMarkdown(lib) {
  var lines = ['# Библиотека', ''];
  lines.push('Обновлено: ' + new Date().toLocaleString('ru-RU'));
  lines.push('');
  var series = (lib.series || []).slice().sort(function (a, b) { return String(a.title || '').localeCompare(String(b.title || ''), 'ru'); });
  series.forEach(function (s) {
    lines.push('## ' + (s.title || 'Без названия') + (s.author ? ' — ' + s.author : ''));
    if (s.readingNow) lines.push('_Читаю сейчас_');
    if (s.note) lines.push('', String(s.note));
    lines.push('');
    (s.books || []).forEach(function (b) {
      var extra = [];
      if (b.rating) extra.push('оценка ' + b.rating + '/5');
      if (b.fresh) extra.push('новая');
      lines.push('- [' + (b.read ? 'x' : ' ') + '] ' + (b.title || 'Без названия') + (extra.length ? ' (' + extra.join(', ') + ')' : ''));
      if (b.note) lines.push('  ' + String(b.note).replace(/\n/g, '\n  '));
    });
    lines.push('');
  });
  return lines.join('\n') + '\n';
}

function getYaClient() {
  if (!P.yandex || !P.yandex.accessToken || !P.yandex.clientId) {
    throw Object.assign(new Error('Вход через Яндекс ещё не выполнен'), { code: 'YA_AUTH' });
  }
  return new YA.YaDiskClient({
    token: P.yandex.accessToken,
    refreshToken: P.yandex.refreshToken || '',
    clientId: P.yandex.clientId,
    expiresAt: P.yandex.expiresAt || 0,
    fetchImpl: function (url, init) { return window.fetch(url, init); },
    onTokens: function (t) {
      P.yandex.accessToken = t.access_token;
      P.yandex.refreshToken = t.refresh_token || P.yandex.refreshToken;
      P.yandex.expiresAt = t.expires_at || P.yandex.expiresAt;
      saveMeta().catch(function () {});
    },
  });
}

async function readRemoteEnvelope() {
  var kind = providerKind();
  if (kind === 'device') return null;
  if (kind === 'folder') {
    await ensureFolderAccess(folderHandle, false);
    return await readFolderEnvelope(folderHandle);
  }
  if (kind === 'yandex') {
    var raw = await getYaClient().pullLibrary();
    if (!raw) return null;
    return core.readEnvelope(raw);
  }
  throw new Error('Неизвестное хранилище: ' + kind);
}

async function writeRemoteEnvelope(env, previousEnv) {
  var kind = providerKind();
  if (kind === 'folder') {
    await ensureFolderAccess(folderHandle, false);
    if (previousEnv) await folderBackup(folderHandle, previousEnv);
    await writeFolderFile(folderHandle, FOLDER_FILE, JSON.stringify(env, null, 2));
    try { await writeFolderFile(folderHandle, FOLDER_MD, makeMarkdown(env.library)); } catch (e) {}
    return;
  }
  if (kind === 'yandex') {
    var client = getYaClient();
    await client.pushLibrary(JSON.stringify(env, null, 2));
    try { await client.pushMarkdown(makeMarkdown(env.library)); } catch (e) {}
    return;
  }
  throw new Error('Сейчас некуда синхронизировать');
}

async function commitSynced(library, revision, opts) {
  opts = opts || {};
  P.base = core.clone(library);
  P.lastRev = revision;
  P.lastSyncAt = Date.now();
  P.lastError = '';
  if (opts.applyToApp) {
    editEpoch++;
    P.data = core.clone(library);
    hooks.applyData(P.data);
  } else {
    P.data = hooks.getData();
  }
  await kvSet('data', P.data);
  await kvSet('base', P.base);
  await saveMeta();
  var label = opts.message || ('синхронизировано: ' + providerName());
  setSyncStatus(opts.status || ('Сохранено: ' + providerName() + ' · ' + timeLabel(P.lastSyncAt)), 'ok');
  noteSaved(label, false);
  updateStorageUi();
  if (dialogOpen()) renderSettings();
}

/* ---------- главный шаг синхронизации ---------- */
async function performSync(manual) {
  if (providerKind() === 'device') {
    if (manual) toast('Сейчас библиотека хранится только на этом устройстве. Выбери папку или Яндекс Диск, чтобы включить синхронизацию.');
    return;
  }
  if (pendingConflict) {
    setSyncStatus('Синхронизация ждёт решения конфликта.', 'warn');
    if (manual) openConflictDialog();
    return;
  }
  if (!navigator.onLine) {
    setSyncStatus('Нет сети — правки сохранены здесь и уйдут, когда появится связь.', 'warn');
    if (manual) toast('Нет сети. Правки сохранены на этом устройстве.', 3500);
    return;
  }
  if (syncBusy) return;

  syncBusy = true;
  var finished = false;
  try {
    if (manual) setSyncStatus('Синхронизирую…', 'info');

    for (var attempt = 0; attempt < 3 && !finished; attempt++) {
      var epoch = editEpoch;
      var local = core.clone(hooks.getData());
      var remote;
      try { remote = await readRemoteEnvelope(); }
      catch (e) { handleSyncError(e, manual); return; }

      if (!remote) {
        var newEnv = core.createEnvelope(local, { device: P.deviceId });
        await writeRemoteEnvelope(newEnv, null);
        if (editEpoch !== epoch) continue;
        await commitSynced(local, newEnv.revision, { applyToApp: false, message: 'сохранено в ' + providerName() });
        finished = true;
        break;
      }

      if (P.lastRev && remote.revision === P.lastRev) {
        if (core.deepEqual(local, P.base)) {
          P.lastSyncAt = Date.now();
          await saveMeta();
          setSyncStatus('Всё актуально · ' + timeLabel(P.lastSyncAt) + ' · ' + providerName(), 'ok');
          if (manual) toast('Всё уже синхронизировано.', 2500);
          finished = true;
          break;
        }
        var pushedEnv = core.createEnvelope(local, { device: P.deviceId });
        await writeRemoteEnvelope(pushedEnv, remote);
        if (editEpoch !== epoch) continue;
        await commitSynced(local, pushedEnv.revision, { applyToApp: false, message: 'сохранено в ' + providerName() });
        finished = true;
        break;
      }

      // В хранилище другая ревизия. Если здесь ничего не менялось — просто берём её.
      if (core.deepEqual(local, P.base)) {
        if (editEpoch !== epoch) continue;
        await handleRemoteAdopted(remote, 'библиотека обновлена: ' + providerName());
        finished = true;
        break;
      }

      // Оба устройства меняли библиотеку — сливаем по общему прошлому снимку.
      var result = core.mergeLibraries(P.base, local, remote.library, {});
      if (result.conflicts.length) {
        pendingConflict = { base: core.clone(P.base), local: local, remote: remote, choices: {}, epoch: epoch };
        setSyncStatus('Найдены расхождения с ' + providerName() + '. Нужно выбрать, что оставить.', 'warn');
        updateStorageUi();
        if (dialogOpen()) renderSettings();
        openConflictDialog();
        return;
      }
      var mergedEnv = core.createEnvelope(result.merged, { device: P.deviceId });
      await writeRemoteEnvelope(mergedEnv, remote);
      if (editEpoch !== epoch) continue;
      await commitSynced(result.merged, mergedEnv.revision, {
        applyToApp: true,
        message: 'объединено и сохранено: ' + providerName(),
        status: 'Изменения с двух устройств объединены · ' + timeLabel(Date.now()) + ' · ' + providerName(),
      });
      finished = true;
      break;
    }

    if (!finished && !pendingConflict) {
      setSyncStatus('Синхронизация не завершилась: правки продолжают поступать. Попробую ещё раз.', 'warn');
      scheduleSync(1200);
    }
  } finally {
    syncBusy = false;
    updateStorageUi();
    if (dialogOpen()) renderSettings();
  }
}

async function handleRemoteAdopted(remote, message) {
  var revision = remote.revision;
  var library = core.clone(remote.library);
  P.base = library;
  P.lastRev = revision;
  P.lastSyncAt = Date.now();
  P.lastError = '';
  P.data = core.clone(library);
  editEpoch++;
  await kvSet('data', P.data);
  await kvSet('base', P.base);
  await saveMeta();
  hooks.applyData(core.clone(library));
  // Старый формат файла без ревизии превращаем в конверт прототипа.
  if (!revision) {
    var env = core.createEnvelope(library, { device: P.deviceId });
    await writeRemoteEnvelope(env, remote);
    P.lastRev = env.revision;
    P.base = core.clone(library);
    await saveBase();
    await saveMeta();
  }
  setSyncStatus((message || 'обновлено') + ' · ' + timeLabel(P.lastSyncAt), 'ok');
  noteSaved(message || 'обновлено', false);
  updateStorageUi();
  if (dialogOpen()) renderSettings();
}

function handleSyncError(e, manual) {
  var msg = friendlyError(e);
  P.lastError = msg;
  saveMeta().catch(function () {});
  setSyncStatus('Не удалось синхронизировать: ' + msg, 'err');
  updateStorageUi();
  if (dialogOpen()) renderSettings();
  if (manual) toast('Не удалось синхронизировать: ' + msg, 6000);
  try { console.warn('BookProto sync:', e); } catch (er) {}
}

/* интерфейс настроек и подключение — ниже */
/* ---------- интерфейс настроек и подключение хранилищ ---------- */

function dialogOpen() {
  var d = document.getElementById('storageDialog');
  return !!(d && d.open);
}

function updateStorageUi() {
  var btn = document.getElementById('storageBtn');
  if (btn) {
    btn.title = 'Хранение: ' + providerName();
    btn.setAttribute('aria-label', 'Настройки хранения. Сейчас: ' + providerName());
    btn.dataset.state = providerKind();
  }
}

async function refreshFolderPermission() {
  if (!folderHandle || typeof folderHandle.queryPermission !== 'function') {
    folderPermission = folderHandle ? 'unknown' : 'none';
    return;
  }
  try { folderPermission = await folderHandle.queryPermission({ mode: 'readwrite' }); }
  catch (e) { folderPermission = 'unknown'; }
}

function openSettings() {
  refreshFolderPermission().then(function () {
    renderSettings();
    var d = document.getElementById('storageDialog');
    if (d && !d.open) d.showModal();
    var input = document.getElementById('yaClientId');
    if (input && !input.value && P.yandex && P.yandex.clientId) input.value = P.yandex.clientId;
  });
}

function closeSettings() {
  var d = document.getElementById('storageDialog');
  if (d && d.open) d.close();
}

function setBadge(id, active) {
  var el = document.getElementById(id);
  if (el) { el.textContent = active ? 'сейчас' : ''; el.hidden = !active; }
}

function renderSettings() {
  var d = document.getElementById('storageDialog');
  if (!d) return;
  var kind = providerKind();
  d.querySelectorAll('[data-card]').forEach(function (c) { c.classList.toggle('active', c.dataset.card === kind); });
  setBadge('badge-device', kind === 'device');
  setBadge('badge-folder', kind === 'folder');
  setBadge('badge-yandex', kind === 'yandex');

  var useDevice = d.querySelector('[data-paction="useDevice"]');
  if (useDevice) useDevice.disabled = kind === 'device';

  var detail = document.getElementById('folderDetail');
  if (detail) {
    if (kind === 'folder' && folderHandle) detail.textContent = 'Сейчас используется папка «' + folderHandle.name + '». Файлы: ' + FOLDER_FILE + ' и ' + FOLDER_MD + '.';
    else if (folderHandle) detail.textContent = 'Последняя выбранная папка: «' + folderHandle.name + '». Сейчас не используется.';
    else detail.textContent = 'Папка пока не выбрана.';
  }
  var allow = document.getElementById('allowFolderBtn');
  if (allow) allow.hidden = !(kind === 'folder' && folderHandle && folderPermission !== 'granted');
  var pick = document.getElementById('pickFolderBtn');
  var fnote = document.getElementById('folderNote');
  if (pick) pick.disabled = typeof window.showDirectoryPicker !== 'function';
  if (fnote) {
    fnote.textContent = typeof window.showDirectoryPicker === 'function'
      ? 'Выбор папки работает в Chrome или Edge на компьютере. Если папка лежит внутри Яндекс Диска, её синхронизирует клиент Диска.'
      : 'В этом браузере нельзя выбрать папку. Нужен Chrome или Edge на компьютере; на iPhone доступ к папке из браузера недоступен.';
  }

  var yaDetail = document.getElementById('yandexDetail');
  if (yaDetail) {
    var bits = [];
    if (P.yandex && P.yandex.accessToken) {
      bits.push('Вход выполнен');
      bits.push(kind === 'yandex' ? 'синхронизация включена' : 'синхронизация сейчас выключена');
      bits.push('файл: app:/library.json');
    } else bits.push('Вход ещё не выполнен');
    yaDetail.textContent = bits.join(' · ');
  }
  var rid = document.getElementById('yaRedirect');
  if (rid) rid.textContent = redirectUri();
  var login = document.getElementById('yaLoginBtn');
  if (login) login.textContent = (P.yandex && P.yandex.accessToken) ? 'Войти заново' : 'Войти через Яндекс';
  var forget = document.getElementById('yaForgetBtn');
  if (forget) forget.hidden = !(P.yandex && P.yandex.accessToken);
  var clientInput = document.getElementById('yaClientId');
  if (clientInput && document.activeElement !== clientInput) clientInput.value = (P.yandex && P.yandex.clientId) || '';

  var st = document.getElementById('syncStatus');
  if (st) { st.textContent = statusText || 'Синхронизация ещё не запускалась.'; st.className = 'psync ' + statusKind; }
  var last = document.getElementById('lastSync');
  if (last) {
    if (P.lastSyncAt) {
      last.textContent = 'Последняя синхронизация: ' + new Date(P.lastSyncAt).toLocaleDateString('ru-RU') + ' в ' + timeLabel(P.lastSyncAt);
    } else last.textContent = 'Синхронизации ещё не было.';
  }
  var cw = document.getElementById('conflictWrap');
  if (cw) cw.hidden = !pendingConflict;
  var sn = document.getElementById('syncNowBtn');
  if (sn) {
    sn.disabled = kind === 'device' || syncBusy;
    sn.textContent = syncBusy ? 'Синхронизирую…' : 'Синхронизировать сейчас';
  }
}

async function onDialogClick(e) {
  var b = e.target.closest && e.target.closest('[data-paction]');
  if (!b) return;
  var action = b.dataset.paction;
  if (action === 'close') { closeSettings(); return; }
  if (action === 'useDevice') { await useDevice(); return; }
  if (action === 'pickFolder') { await chooseFolder(); return; }
  if (action === 'allowFolder') {
    try {
      await ensureFolderAccess(folderHandle, true);
      await refreshFolderPermission();
      setSyncStatus('Доступ к папке разрешён — синхронизирую…', 'info');
      renderSettings();
      await enqueueSync(true);
    } catch (err) { handleSyncError(err, true); }
    renderSettings();
    return;
  }
  if (action === 'syncNow') { await enqueueSync(true); renderSettings(); return; }
  if (action === 'yaLogin') { await startYandexLogin(); return; }
  if (action === 'yaForget') { await forgetYandex(); return; }
  if (action === 'copyRedirect') {
    try { await navigator.clipboard.writeText(redirectUri()); toast('Адрес скопирован — вставь его в Redirect URI при регистрации приложения.', 5000); }
    catch (err) { setSyncStatus('Не удалось скопировать автоматически — выдели адрес вручную.', 'warn'); renderSettings(); }
    return;
  }
  if (action === 'openConflict') { if (pendingConflict) openConflictDialog(); return; }
}

async function useDevice() {
  if (pendingConflict) { openConflictDialog(); return; }
  if (providerKind() === 'device') return;
  if (!confirm('Отключить синхронизацию?\n\nБиблиотека останется на этом устройстве. Копия в прежнем хранилище тоже не удаляется.')) return;
  P.provider = { kind: 'device' };
  P.lastRev = null;
  P.lastSyncAt = 0;
  P.lastError = '';
  P.base = core.clone(hooks.getData());
  await saveBase();
  await saveMeta();
  setSyncStatus('Данные хранятся только на этом устройстве.', 'info');
  updateStorageUi();
  if (dialogOpen()) renderSettings();
  toast('Синхронизация отключена. Копия на устройстве осталась.', 3500);
}

async function chooseFolder() {
  if (pendingConflict) { openConflictDialog(); return; }
  if (typeof window.showDirectoryPicker !== 'function') {
    setSyncStatus('В этом браузере нельзя выбрать папку — нужен Chrome или Edge на компьютере.', 'err');
    if (dialogOpen()) renderSettings();
    toast('Выбор папки недоступен в этом браузере.', 4500);
    return;
  }
  var h;
  try { h = await window.showDirectoryPicker({ mode: 'readwrite', id: 'booklib-proto' }); }
  catch (e) { if (e && e.name === 'AbortError') return; handleSyncError(e, true); return; }
  await connectFolder(h);
}

async function adoptRemoteAfterConnect(kind, env, handle) {
  await kvSet('backup.beforeConnect', core.clone(hooks.getData())).catch(function () {});
  P.provider = { kind: kind };
  if (kind === 'folder') { folderHandle = handle; folderPermission = 'granted'; await kvSet('folderHandle', handle); }
  P.lastRev = env.revision || null;
  P.lastSyncAt = Date.now();
  P.lastError = '';
  P.base = core.clone(env.library);
  P.data = core.clone(env.library);
  editEpoch++;
  await kvSet('data', P.data);
  await kvSet('base', P.base);
  await saveMeta();
  hooks.applyData(core.clone(env.library));

  if (!env.revision) {
    var upgrade = core.createEnvelope(env.library, { device: P.deviceId });
    await writeRemoteEnvelope(upgrade, env);
    P.lastRev = upgrade.revision;
    P.base = core.clone(env.library);
    await saveBase();
    await saveMeta();
  }

  setSyncStatus('Библиотека загружена из ' + providerName() + ' · ' + timeLabel(P.lastSyncAt), 'ok');
  noteSaved('загружено: ' + providerName(), false);
  toast('Библиотека взята из ' + providerName() + '. Прежняя копия на устройстве сохранена в резерве.', 5000);
  updateStorageUi();
  if (dialogOpen()) renderSettings();
}

async function writeLocalAsNewConnection(kind, handle, previousEnv) {
  var old = { provider: P.provider, lastRev: P.lastRev, base: P.base, lastSyncAt: P.lastSyncAt, folderHandle: folderHandle };
  await kvSet('backup.beforeConnect', core.clone(hooks.getData())).catch(function () {});
  P.provider = { kind: kind };
  if (kind === 'folder') { folderHandle = handle; folderPermission = 'granted'; await kvSet('folderHandle', handle); }
  var local = core.clone(hooks.getData());
  var env = core.createEnvelope(local, { device: P.deviceId });
  try { await writeRemoteEnvelope(env, previousEnv || null); }
  catch (e) {
    P.provider = old.provider; P.lastRev = old.lastRev; P.base = old.base; P.lastSyncAt = old.lastSyncAt;
    folderHandle = old.folderHandle;
    handleSyncError(e, true);
    return;
  }
  P.lastRev = env.revision;
  P.lastSyncAt = Date.now();
  P.lastError = '';
  P.base = core.clone(local);
  P.data = hooks.getData();
  await kvSet('data', P.data);
  await kvSet('base', P.base);
  await saveMeta();
  setSyncStatus('Синхронизация включена: ' + providerName() + ' · ' + timeLabel(P.lastSyncAt), 'ok');
  noteSaved('синхронизация включена: ' + providerName(), false);
  toast('Готово. Библиотека сохранена в ' + providerName() + '. Теперь её можно открыть на другом устройстве.', 5000);
  updateStorageUi();
  if (dialogOpen()) renderSettings();
}

async function connectFolder(handle) {
  if (pendingConflict) { openConflictDialog(); return; }
  var env = null;
  try {
    if (typeof handle.requestPermission === 'function') {
      var perm = await handle.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') { setSyncStatus('Доступ к папке не разрешён.', 'warn'); if (dialogOpen()) renderSettings(); return; }
    }
    folderPermission = 'granted';
    env = await readFolderEnvelope(handle);
  } catch (e) { handleSyncError(e, true); return; }

  if (env && env.library && Array.isArray(env.library.series)) {
    var take = confirm('В выбранной папке уже есть библиотека (' + shortCounts(env.library) + ').\n\nЗагрузить её на это устройство?\n\n«ОК» — взять из папки. «Отмена» — спрошу, записать ли туда библиотеку с этого устройства.');
    if (take) { await adoptRemoteAfterConnect('folder', env, handle); return; }
    if (!confirm('Заменить библиотеку в выбранной папке библиотекой с этого устройства?\n\nСтарый файл будет сначала сохранён в папку backup.')) return;
    await writeLocalAsNewConnection('folder', handle, env);
    return;
  }
  await writeLocalAsNewConnection('folder', handle, null);
}

async function startYandexLogin() {
  var input = document.getElementById('yaClientId');
  var clientId = ((input && input.value) || '').trim();
  if (!clientId) {
    setSyncStatus('Укажи ID OAuth-приложения — иначе Яндекс не знает, куда вернуть после входа.', 'warn');
    if (dialogOpen()) renderSettings();
    if (input) input.focus();
    return;
  }
  if (P.yandex && P.yandex.clientId && P.yandex.clientId !== clientId) P.yandex = { clientId: clientId };
  else P.yandex = Object.assign({}, P.yandex || {}, { clientId: clientId });
  await saveMeta();
  try {
    var pair = await YA.pkcePair();
    var state = YA.randomState();
    var ruri = redirectUri();
    sessionStorage.setItem(OAUTH_PENDING_KEY, JSON.stringify({ clientId: clientId, state: state, verifier: pair.verifier, redirectUri: ruri }));
    location.assign(YA.buildAuthUrl({ clientId: clientId, redirectUri: ruri, state: state, challenge: pair.challenge, method: pair.method }));
  } catch (e) { handleSyncError(e, true); }
}

async function forgetYandex() {
  if (!confirm('Забыть вход через Яндекс в этом браузере?\n\nКопия библиотеки на устройстве останется.')) return;
  if (providerKind() === 'yandex') {
    P.provider = { kind: 'device' }; P.lastRev = null; P.lastSyncAt = 0; P.base = core.clone(hooks.getData());
  }
  if (P.yandex) P.yandex = P.yandex.clientId ? { clientId: P.yandex.clientId } : null;
  P.lastError = '';
  await saveBase(); await saveMeta();
  setSyncStatus('Вход через Яндекс забыт. Данные остались на устройстве.', 'info');
  updateStorageUi();
  if (dialogOpen()) renderSettings();
}

async function connectYandexAfterAuth() {
  if (pendingConflict) { openConflictDialog(); return; }
  try {
    var raw = await getYaClient().pullLibrary();
    var env = raw ? core.readEnvelope(raw) : null;
    if (env && env.library && Array.isArray(env.library.series)) {
      var take = confirm('В вашем Яндекс Диске уже есть библиотека (' + shortCounts(env.library) + ').\n\nЗагрузить её на это устройство?\n\n«ОК» — взять из Диска. «Отмена» — спрошу, записать ли туда библиотеку с этого устройства.');
      if (take) { await adoptRemoteAfterConnect('yandex', env, null); return; }
      if (!confirm('Заменить библиотеку в Яндекс Диске библиотекой с этого устройства?\n\nФайл app:/library.json в папке приложения будет заменён.')) return;
      await writeLocalAsNewConnection('yandex', null, env);
      return;
    }
    await writeLocalAsNewConnection('yandex', null, null);
  } catch (e) {
    handleSyncError(e, true);
    if (dialogOpen()) renderSettings();
  }
}

/* ---------- конфликт двух устройств ---------- */
function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
  });
}

function findToken(list, token) {
  var m = /^id:(.*)#\d+$/.exec(String(token || ''));
  if (!m) return null;
  return (list || []).filter(function (x) { return String(x.id) === m[1]; })[0] || null;
}

function conflictContext(c, st) {
  var p = c.path || [];
  var lib = st.local || hooks.getData();
  var series = null, book = null, rec = null;
  try {
    if (p[0] === 'series') {
      series = findToken(lib.series || [], p[1]) || findToken((st.remote.library || {}).series || [], p[1]);
      var bi = p.indexOf('books');
      if (bi >= 0 && series) book = findToken(series.books || [], p[bi + 1]);
    } else if (p[0] === 'recs') rec = findToken(lib.recs || [], p[1]);
  } catch (e) {}
  var field = p.length ? p[p.length - 1] : '';
  if (field && /^(id:.*|json:.*)#\d+$/.test(field)) field = '';
  var labels = {
    note: 'заметка', rating: 'оценка', read: 'отметка «прочитано»', readingNow: 'отметка «читаю сейчас»',
    title: 'название', author: 'автор', year: 'год', type: 'тип', verdict: 'вердикт', genre: 'жанр',
    fresh: 'метка «новая»', notfinished: 'статус «не дописана»', showAll: 'показывать все книги',
    total: 'число книг', link: 'ссылка', fmtText: 'бумажная книга', fmtAudio: 'аудиокнига',
    desc: 'описание', cover: 'обложка', url: 'ссылка', ratingScale: 'шкала оценок',
  };
  var parts = [];
  if (book) parts.push('Книга «' + (book.title || 'Без названия') + '»');
  else if (series) parts.push('Серия «' + (series.title || 'Без названия') + '»');
  else if (rec) parts.push('Рекомендация «' + (rec.title || 'Без названия') + '»');
  if (field) parts.push(labels[field] || field);
  if (!parts.length) parts.push('Библиотека');
  return parts.join(' · ');
}

function conflictValueText(v, missing) {
  if (missing) return 'нет — удалено';
  if (v === null) return 'пусто (null)';
  if (v === undefined) return 'нет значения';
  if (typeof v === 'string') {
    if (v === '') return 'пусто';
    return v.length > 1500 ? v.slice(0, 1500) + '…' : v;
  }
  if (typeof v === 'boolean') return v ? 'да' : 'нет';
  if (typeof v === 'object') {
    try { var j = JSON.stringify(v, null, 2); return j.length > 2000 ? j.slice(0, 2000) + '…' : j; }
    catch (e) { return String(v); }
  }
  return String(v);
}

function getConflictDialog() {
  if (conflictDialog) return conflictDialog;
  conflictDialog = document.createElement('dialog');
  conflictDialog.id = 'conflictDialog';
  conflictDialog.className = 'pmodal pmodal-wide';
  conflictDialog.setAttribute('aria-labelledby', 'conflictTitle');
  conflictDialog.addEventListener('click', function (e) { onConflictClick(e).catch(function (err) { showConflictError(err); }); });
  conflictDialog.addEventListener('cancel', function () { skipConflictForNow(); });
  document.body.appendChild(conflictDialog);
  return conflictDialog;
}

function closeConflictDialog() { if (conflictDialog && conflictDialog.open) conflictDialog.close(); }

function showConflictError(err) {
  if (!pendingConflict) return;
  pendingConflict.error = friendlyError(err);
  if (conflictDialog && conflictDialog.open) renderConflictDialog();
}

function skipConflictForNow() {
  pendingConflict && (pendingConflict.error = '');
  setSyncStatus('Расхождения ждут решения. Нажми «синхронизировать» или «решить конфликт», чтобы вернуться к выбору.', 'warn');
  updateStorageUi();
  if (dialogOpen()) renderSettings();
}

function openConflictDialog() {
  if (!pendingConflict) return;
  pendingConflict.error = '';
  if (dialogOpen()) closeSettings();
  renderConflictDialog();
  var d = getConflictDialog();
  if (!d.open) d.showModal();
}

function renderConflictDialog() {
  var d = getConflictDialog();
  var st = pendingConflict;
  if (!st) return;
  var res = core.mergeLibraries(st.base, st.local, st.remote.library, { choices: st.choices });
  st.result = res;
  var remoteName = providerName();
  var cards = res.conflicts.map(function (c) {
    var label = conflictContext(c, st);
    return '<section class="pconflict">' +
      '<h3>' + escHtml(label) + '</h3>' +
      '<div class="pcompare">' +
        '<div><div class="pcomparehead">На этом устройстве</div><pre>' + escHtml(conflictValueText(c.local, c.localMissing)) + '</pre></div>' +
        '<div><div class="pcomparehead">' + escHtml(remoteName) + '</div><pre>' + escHtml(conflictValueText(c.remote, c.remoteMissing)) + '</pre></div>' +
      '</div>' +
      '<div class="pchoices">' +
        '<button type="button" class="btn mini" data-caction="side" data-ckey="' + escHtml(c.key) + '" data-cside="local">Оставить на устройстве</button>' +
        '<button type="button" class="btn mini" data-caction="side" data-ckey="' + escHtml(c.key) + '" data-cside="remote">Взять из хранилища</button>' +
      '</div></section>';
  }).join('');
  var body = res.conflicts.length
    ? '<p class="plead">Эти поля одновременно изменились на двух устройствах. Выбери вариант для каждого. Пока не выбрано всё, изменения не записываются в хранилище — ничего не потеряется.</p>' + cards
    : '<p class="plead">Выбор сделан — применяю…</p>';
  if (st.error) body += '<div class="perror" role="alert">' + escHtml(st.error) + '</div>';
  d.innerHTML = '<div class="pmodal-inner">' +
    '<header class="phead"><div><div class="peye">Нужно выбрать</div><h2 id="conflictTitle">Расхождения на двух устройствах</h2></div>' +
    '<button type="button" class="btn icon" data-caction="close" aria-label="Закрыть и решить позже">×</button></header>' +
    '<div class="pbody">' + body + '</div>' +
    '<footer class="pfoot">' +
      (res.conflicts.length ? '<button type="button" class="btn" data-caction="close">Решить позже</button>' : '<button type="button" class="btn" data-caction="retry">Повторить</button>') +
    '</footer></div>';
}

async function onConflictClick(e) {
  var b = e.target.closest && e.target.closest('[data-caction]');
  if (!b) return;
  var action = b.dataset.caction;
  if (action === 'close') { skipConflictForNow(); closeConflictDialog(); return; }
  if (action === 'side') {
    pendingConflict.choices[b.dataset.ckey] = b.dataset.cside;
    var res = core.mergeLibraries(pendingConflict.base, pendingConflict.local, pendingConflict.remote.library, { choices: pendingConflict.choices });
    pendingConflict.error = '';
    if (res.conflicts.length) renderConflictDialog();
    else await commitConflictChoices();
    return;
  }
  if (action === 'retry') { pendingConflict.error = ''; await commitConflictChoices(); return; }
}

async function commitConflictChoices() {
  var st = pendingConflict;
  if (!st) return;
  var res = core.mergeLibraries(st.base, st.local, st.remote.library, { choices: st.choices });
  if (res.conflicts.length) { renderConflictDialog(); return; }
  if (!core.deepEqual(hooks.getData(), st.local)) {
    pendingConflict = null; closeConflictDialog();
    toast('Данные на устройстве успели измениться — проверяю заново.', 4500);
    await enqueueSync(true);
    return;
  }
  var latest;
  try { latest = await readRemoteEnvelope(); }
  catch (e) { showConflictError(e); return; }
  if (!latest || latest.revision !== st.remote.revision) {
    pendingConflict = null; closeConflictDialog();
    toast('В хранилище что-то успело измениться — проверяю заново.', 4500);
    await enqueueSync(true);
    return;
  }
  var merged = res.merged;
  var env = core.createEnvelope(merged, { device: P.deviceId });
  try { await writeRemoteEnvelope(env, latest); }
  catch (e) { showConflictError(e); return; }
  if (!core.deepEqual(hooks.getData(), st.local)) {
    showConflictError(new Error('Данные на устройстве изменились во время сохранения. Закрой окно — синхронизация проверит всё заново.'));
    return;
  }
  pendingConflict = null;
  await commitSynced(merged, env.revision, {
    applyToApp: true,
    message: 'расхождения решены и сохранены',
    status: 'Расхождения решены · ' + timeLabel(Date.now()) + ' · ' + providerName(),
  });
  closeConflictDialog();
  toast('Готово. Расхождения решены, изменения сохранены.', 4200);
}

/* ---------- запуск после загрузки интерфейса ---------- */
function wireUi() {
  if (listenersWired) return;
  listenersWired = true;
  var btn = document.getElementById('storageBtn');
  if (btn) btn.addEventListener('click', openSettings);
  var d = document.getElementById('storageDialog');
  if (d) d.addEventListener('click', function (e) { onDialogClick(e).catch(function (err) { handleSyncError(err, true); }); });
  var t = document.getElementById('protoToast');
  if (t) t.addEventListener('click', function () { t.classList.remove('on'); });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    navigator.serviceWorker.register('./sw.js').catch(function (e) { console.warn('SW:', e); });
  }
}

async function afterLoad() {
  if (afterLoadDone) return;
  afterLoadDone = true;
  var params = new URLSearchParams(location.search);
  wireUi();
  registerServiceWorker();

  window.addEventListener('online', function () {
    if (providerKind() !== 'device') { setSyncStatus('Сеть появилась — синхронизирую…', 'info'); scheduleSync(250); }
  });
  window.addEventListener('offline', function () {
    if (providerKind() !== 'device') setSyncStatus('Нет сети — правки сохраняются на устройстве и уйдут позже.', 'warn');
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && providerKind() !== 'device' && !pendingConflict) scheduleSync(200);
  });
  window.setInterval(function () {
    if (document.visibilityState === 'visible' && providerKind() !== 'device' && !pendingConflict) scheduleSync(0);
  }, 60000);

  await refreshFolderPermission();
  if (providerKind() === 'device') setSyncStatus('Данные пока хранятся только на этом устройстве.', 'info');
  else if (providerKind() === 'folder') {
    setSyncStatus(folderPermission === 'granted' ? 'Папка подключена — синхронизирую…' : 'Нужно снова разрешить доступ к папке — открой настройки хранения.', folderPermission === 'granted' ? 'info' : 'warn');
  } else if (providerKind() === 'yandex') setSyncStatus('Яндекс Диск подключён — синхронизирую…', 'info');

  updateStorageUi();
  if (P.lastError) toast(P.lastError, 7000);
  if (!P.hintShown && providerKind() === 'device') {
    P.hintShown = true;
    saveMeta().catch(function () {});
    setTimeout(function () {
      if (!dialogOpen()) toast('Прототип: копия уже на этом устройстве. Выбери, куда её ещё хранить, — кнопка «хранение» вверху.', 7500);
    }, 900);
  }

  if (params.get('settings') === '1') {
    setTimeout(function () { if (!dialogOpen()) openSettings(); }, 350);
  }
  if (oauthPending) {
    oauthPending = false;
    setTimeout(function () { connectYandexAfterAuth(); }, 500);
    return;
  }
  if (providerKind() === 'folder' && folderPermission === 'granted') scheduleSync(300);
  else if (providerKind() === 'yandex') scheduleSync(300);
}

window.BookProto = {
  init: init,
  bind: bind,
  initialData: initialData,
  saveFromApp: saveFromApp,
  afterLoad: afterLoad,
  openSettings: openSettings,
  // Для проверок прототипа; рабочий интерфейс сюда не ходит.
  _state: P,
  _getPendingConflict: function () { return pendingConflict; },
  _enqueueSync: enqueueSync,
  _connectFolder: connectFolder,
  _connectYandexAfterAuth: connectYandexAfterAuth,
  _debug: {
    get folderHandle() { return folderHandle; },
    get folderPermission() { return folderPermission; },
    pathKey: function (p) { return JSON.stringify(p); },
  },
};
})();
