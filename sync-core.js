/* Слияние библиотек без сервера.
   Это чистое ядро прототипа: сравнение трёх снимков — прошлого общего,
   местного и из хранилища. Оно не знает ни про браузер, ни про Яндекс. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.LibSyncCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MISSING = Symbol('missing');
  var KEYED_LIST_NAMES = { series: true, recs: true, books: true };

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function clone(value) {
    if (value === MISSING || value === undefined) return value;
    return JSON.parse(JSON.stringify(value));
  }

  function deepEqual(a, b) {
    if (a === b) return true;
    if (a === MISSING || b === MISSING) return a === b;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
      return true;
    }
    var ak = Object.keys(a), bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    for (var k = 0; k < ak.length; k++) {
      var key = ak[k];
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }

  function canonical(value) {
    if (value === undefined) return 'undefined';
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    return '{' + Object.keys(value).sort().map(function (k) {
      return JSON.stringify(k) + ':' + canonical(value[k]);
    }).join(',') + '}';
  }

  function pathKey(path) { return JSON.stringify(path); }

  /* Позиция в списке книг определяется id и номером повторения.
     В библиотеке встречаются одинаковые id (например, двойной «Космер»),
     поэтому просто id как ключ потерял бы одну из записей. */
  function tokenize(list) {
    var seen = Object.create(null);
    return (list || []).map(function (item) {
      var base;
      if (isPlainObject(item) && item.id !== undefined && item.id !== null) base = 'id:' + String(item.id);
      else base = 'json:' + canonical(item);
      var n = seen[base] || 0;
      seen[base] = n + 1;
      return base + '#' + n;
    });
  }

  function arrayMap(list, keys) {
    var map = new Map();
    (list || []).forEach(function (item, i) { map.set(keys[i], item); });
    return map;
  }

  function sameOrder(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function mergeKeyedArrays(baseArr, localArr, remoteArr, path, ctx) {
    var bt = tokenize(baseArr), lt = tokenize(localArr), rt = tokenize(remoteArr);
    var bm = arrayMap(baseArr, bt), lm = arrayMap(localArr, lt), rm = arrayMap(remoteArr, rt);
    var all = new Set();
    [bt, lt, rt].forEach(function (arr) { arr.forEach(function (t) { all.add(t); }); });
    var result = new Map();
    all.forEach(function (token) {
      var b = bm.has(token) ? bm.get(token) : MISSING;
      var l = lm.has(token) ? lm.get(token) : MISSING;
      var r = rm.has(token) ? rm.get(token) : MISSING;
      var value = mergeValue(b, l, r, path.concat([token]), ctx);
      if (value !== MISSING) result.set(token, value);
    });

    // Порядок меняется только явным действием «поставить на позицию».
    // Берём сторону, которая меняла порядок; иначе местный порядок.
    var order = lt;
    if (sameOrder(lt, bt) && !sameOrder(rt, bt)) order = rt;
    var ordered = [], used = new Set();
    order.concat(rt, lt).forEach(function (token) {
      if (result.has(token) && !used.has(token)) { used.add(token); ordered.push(result.get(token)); }
    });
    return ordered;
  }

  function specialNumberField(key, base, local, remote) {
    if (key !== 'updated' && key !== 'sitesUpdated' && key !== 'created') return null;
    var nums = [], map = { base: base, local: local, remote: remote };
    ['base', 'local', 'remote'].forEach(function (name) {
      var v = map[name];
      if (typeof v === 'number' && isFinite(v)) nums.push(v);
    });
    if (!nums.length) return null;
    var isMin = key === 'created';
    var result = isMin ? Math.min.apply(null, nums) : Math.max.apply(null, nums);
    return { known: true, value: result };
  }

  function conflictValue(value) {
    return value === MISSING ? null : clone(value);
  }

  function mergeValue(base, local, remote, path, ctx) {
    if (local === MISSING && remote === MISSING) return MISSING;
    if (local !== MISSING && remote !== MISSING && deepEqual(local, remote)) return clone(local);
    if (base !== MISSING && local !== MISSING && deepEqual(local, base)) return remote === MISSING ? MISSING : clone(remote);
    if (base !== MISSING && remote !== MISSING && deepEqual(remote, base)) return local === MISSING ? MISSING : clone(local);

    if (base === MISSING) {
      if (local === MISSING || remote === MISSING) return clone(local === MISSING ? remote : local);
      if (isPlainObject(local) && isPlainObject(remote)) return mergeObjects({}, local, remote, path, ctx);
      if (Array.isArray(local) && Array.isArray(remote) && KEYED_LIST_NAMES[path[path.length - 1]]) {
        return mergeKeyedArrays([], local, remote, path, ctx);
      }
    }

    if (isPlainObject(base) && isPlainObject(local) && isPlainObject(remote)) {
      return mergeObjects(base, local, remote, path, ctx);
    }
    if (Array.isArray(base) && Array.isArray(local) && Array.isArray(remote) &&
        KEYED_LIST_NAMES[path[path.length - 1]]) {
      return mergeKeyedArrays(base, local, remote, path, ctx);
    }

    var key = pathKey(path);
    var choice = ctx.choices && Object.prototype.hasOwnProperty.call(ctx.choices, key) ? ctx.choices[key] : null;
    var chosen;
    if (choice === 'local') chosen = local;
    else if (choice === 'remote') chosen = remote;
    else {
      // По умолчанию не теряем данные: изменённая запись важнее удаления.
      chosen = local === MISSING ? remote : local;
    }
    if (!choice) {
      ctx.conflicts.push({
        key: key,
        path: path.slice(),
        kind: (local === MISSING || remote === MISSING) ? 'presence' : 'value',
        base: conflictValue(base),
        local: conflictValue(local),
        remote: conflictValue(remote),
        localMissing: local === MISSING,
        remoteMissing: remote === MISSING,
      });
    }
    return chosen === MISSING ? MISSING : clone(chosen);
  }

  function mergeObjects(base, local, remote, path, ctx) {
    var out = {};
    var keys = new Set();
    [base, local, remote].forEach(function (obj) { Object.keys(obj).forEach(function (k) { keys.add(k); }); });
    keys.forEach(function (key) {
      var hasBase = Object.prototype.hasOwnProperty.call(base, key) && base[key] !== undefined;
      var hasLocal = Object.prototype.hasOwnProperty.call(local, key) && local[key] !== undefined;
      var hasRemote = Object.prototype.hasOwnProperty.call(remote, key) && remote[key] !== undefined;
      var b = hasBase ? base[key] : MISSING;
      var l = hasLocal ? local[key] : MISSING;
      var r = hasRemote ? remote[key] : MISSING;

      var special = specialNumberField(key, b, l, r);
      if (special && special.known) { out[key] = special.value; return; }

      var value = mergeValue(b, l, r, path.concat([key]), ctx);
      if (value !== MISSING) out[key] = value;
    });
    return out;
  }

  function mergeLibraries(base, local, remote, options) {
    var ctx = { conflicts: [], choices: (options && options.choices) || null };
    if (!isPlainObject(local) || !isPlainObject(remote)) throw new Error('Ожидались два объекта библиотеки');
    if (base !== null && base !== undefined && !isPlainObject(base)) throw new Error('Ожидался объект прошлого снимка');
    var result = mergeValue(base === null || base === undefined ? {} : base, local, remote, [], ctx);
    return { merged: result, conflicts: ctx.conflicts };
  }

  function newRevision() {
    try {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    } catch (e) {}
    return String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function createEnvelope(library, options) {
    options = options || {};
    return {
      format: 'book-library-local-first',
      formatVersion: 1,
      revision: options.revision || newRevision(),
      savedAt: new Date().toISOString(),
      device: options.device || '',
      library: clone(library),
    };
  }

  function readEnvelope(input) {
    var value = input;
    if (typeof input === 'string') value = JSON.parse(input);
    if (!isPlainObject(value)) throw new Error('Файл не похож на библиотеку');
    if (value.format === 'book-library-local-first' && value.library && Array.isArray(value.library.series)) {
      return { revision: value.revision || null, savedAt: value.savedAt || null, device: value.device || '', library: value.library };
    }
    if (Array.isArray(value.series)) {
      return { revision: null, savedAt: null, device: '', library: value };
    }
    throw new Error('Файл не похож на библиотеку');
  }

  return {
    mergeLibraries: mergeLibraries,
    deepEqual: deepEqual,
    clone: clone,
    createEnvelope: createEnvelope,
    readEnvelope: readEnvelope,
    newRevision: newRevision,
    canonical: canonical,
  };
});