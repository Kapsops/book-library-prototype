import test from 'node:test';
import assert from 'node:assert/strict';
import core from '../sync-core.js';

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function lib() {
  return {
    ratingScale: 5,
    recs: [],
    series: [{
      id: 's1', title: 'Серия один', author: 'Автор', note: '', rating: 0,
      updated: 100, readingNow: false, showAll: true,
      books: [
        { id: 'b1', title: 'Книга один', read: false, rating: 0, note: '', genre: ['фэнтези'] },
        { id: 'b2', title: 'Книга два', read: false, rating: 0, note: '', genre: ['фэнтези'] },
      ],
    }],
  };
}

test('если менялось только одно устройство, побеждает его версия', () => {
  const base = lib();
  const local = clone(base);
  local.series[0].books[0].read = true;
  let r = core.mergeLibraries(base, local, clone(base));
  assert.equal(r.merged.series[0].books[0].read, true);
  assert.equal(r.conflicts.length, 0);
  const remote = clone(base);
  remote.series[0].books[1].note = 'с другого устройства';
  r = core.mergeLibraries(base, base, remote);
  assert.equal(r.merged.series[0].books[1].note, 'с другого устройства');
  assert.equal(r.conflicts.length, 0);
});

test('разные серии, изменённые на разных устройствах, обе остаются', () => {
  const base = lib();
  base.series.push({ id: 's2', title: 'Серия два', note: '', updated: 100, books: [{ id: 'c1', title: 'Другая книга', read: false }] });
  const local = clone(base), remote = clone(base);
  local.series[0].books[0].read = true;
  remote.series[1].note = 'прочитаю';
  remote.series[1].books[0].rating = 4;
  const r = core.mergeLibraries(base, local, remote);
  assert.equal(r.merged.series[0].books[0].read, true);
  assert.equal(r.merged.series[1].note, 'прочитаю');
  assert.equal(r.merged.series[1].books[0].rating, 4);
  assert.equal(r.conflicts.length, 0);
});

test('в одной серии разные поля и разные книги сливаются', () => {
  const base = lib();
  const local = clone(base), remote = clone(base);
  local.series[0].note = 'моя заметка';
  local.series[0].books[0].rating = 5;
  local.series[0].updated = 200;
  remote.series[0].books[0].read = true;
  remote.series[0].books[1].note = 'заметка к второй';
  remote.series[0].updated = 300;
  const r = core.mergeLibraries(base, local, remote);
  assert.equal(r.merged.series[0].note, 'моя заметка');
  assert.equal(r.merged.series[0].books[0].rating, 5);
  assert.equal(r.merged.series[0].books[0].read, true);
  assert.equal(r.merged.series[0].books[1].note, 'заметка к второй');
  assert.equal(r.merged.series[0].updated, 300, 'служебное время не должно считаться конфликтом');
  assert.equal(r.conflicts.length, 0);
});

test('одинаковое изменение на обоих устройствах — не конфликт', () => {
  const base = lib();
  const local = clone(base), remote = clone(base);
  local.series[0].books[0].read = true;
  remote.series[0].books[0].read = true;
  const r = core.mergeLibraries(base, local, remote);
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.merged.series[0].books[0].read, true);
});

test('разные значения одного поля дают конфликт; выбор решает его', () => {
  const base = lib();
  const local = clone(base), remote = clone(base);
  local.series[0].note = 'моя версия';
  remote.series[0].note = 'версия из Диска';
  let r = core.mergeLibraries(base, local, remote);
  assert.equal(r.conflicts.length, 1);
  assert.deepEqual(r.conflicts[0].path, ['series', 'id:s1#0', 'note']);
  assert.equal(r.merged.series[0].note, 'моя версия');
  const key = r.conflicts[0].key;
  r = core.mergeLibraries(base, local, remote, { choices: { [key]: 'remote' } });
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.merged.series[0].note, 'версия из Диска');
  r = core.mergeLibraries(base, local, remote, { choices: { [key]: 'local' } });
  assert.equal(r.merged.series[0].note, 'моя версия');
  assert.equal(r.conflicts.length, 0);
});

test('удаление одной серии при неизменной другой стороне проходит', () => {
  const base = lib();
  const local = clone(base);
  local.series = [];
  const r = core.mergeLibraries(base, local, clone(base));
  assert.equal(r.merged.series.length, 0);
  assert.equal(r.conflicts.length, 0);
});

test('удаление против правки не проходит молча', () => {
  const base = lib();
  const local = clone(base);
  local.series = [];
  const remote = clone(base);
  remote.series[0].note = 'изменено на другом';
  let r = core.mergeLibraries(base, local, remote);
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].kind, 'presence');
  assert.equal(r.merged.series.length, 1, 'по умолчанию спасаем изменённую версию');
  const key = r.conflicts[0].key;
  r = core.mergeLibraries(base, local, remote, { choices: { [key]: 'local' } });
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.merged.series.length, 0);
});

test('новые серии с двух устройств складываются вместе', () => {
  const base = lib();
  const local = clone(base), remote = clone(base);
  local.series.push({ id: 'new-local', title: 'Новая здесь', books: [] });
  remote.series.push({ id: 'new-remote', title: 'Новая там', books: [] });
  const r = core.mergeLibraries(base, local, remote);
  assert.deepEqual(r.merged.series.map(s => s.id).sort(), ['new-local', 'new-remote', 's1']);
  assert.equal(r.conflicts.length, 0);
});

test('дубли одинаковых id не теряются', () => {
  const base = lib();
  base.series[0].books = [
    { id: 'dup', title: 'Одинаковая', read: false },
    { id: 'dup', title: 'Одинаковая', read: false },
  ];
  const local = clone(base);
  local.series[0].books[0].read = true;
  const r = core.mergeLibraries(base, local, clone(base));
  assert.equal(r.merged.series[0].books.length, 2);
  assert.equal(r.merged.series[0].books[0].read, true);
  assert.equal(r.merged.series[0].books[1].read, false);
});

test('личный порядок книг сохраняется при правке извне', () => {
  const base = lib();
  const local = clone(base);
  local.series[0].books = [local.series[0].books[1], local.series[0].books[0]];
  const remote = clone(base);
  remote.series[0].note = 'заметка';
  const r = core.mergeLibraries(base, local, remote);
  assert.deepEqual(r.merged.series[0].books.map(b => b.id), ['b2', 'b1']);
  assert.equal(r.merged.series[0].note, 'заметка');
  assert.equal(r.conflicts.length, 0);
});

test('конверт с ревизией читается и библиотека не меняется', () => {
  const source = lib();
  const env = core.createEnvelope(source, { device: 'test-device', revision: 'rev-1' });
  assert.equal(env.revision, 'rev-1');
  assert.equal(env.device, 'test-device');
  const got = core.readEnvelope(JSON.stringify(env));
  assert.equal(got.revision, 'rev-1');
  assert.deepEqual(got.library, source);
  assert.deepEqual(core.readEnvelope(source).library, source);
});
