import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
const { getState, setDay, applyRows, exportJSON, importJSON, clearAll } = await import('../js/store.js');
const D = '2026-09-01';

test('中抜けを保存し、壊れた値や空の行は捨てる', () => {
  clearAll();
  setDay(D, { away: [{ from: '13:00', to: '14:30' }, {}, { from: 'x', to: '15:00' }, null] });
  assert.deepEqual(getState().days[D].away, [{ from: '13:00', to: '14:30' }, { to: '15:00' }]);
  setDay(D, { away: [] });
  assert.equal(getState().days[D], undefined);
  setDay(D, { away: 'oops' });
  assert.equal(getState().days[D], undefined);
});

test('スクショを読み込み直しても中抜けは残る', () => {
  clearAll();
  setDay(D, { in: '09:00', away: [{ from: '13:00', to: '14:00' }] });
  applyRows([{ date: D, in: '09:10', out: '18:00' }]);
  assert.deepEqual(getState().days[D], { in: '09:10', out: '18:00', away: [{ from: '13:00', to: '14:00' }] });
});

test('バックアップの書き出しと読み込みで中抜けが戻る', () => {
  clearAll();
  setDay(D, { in: '09:00', out: '18:00', away: [{ from: '13:00', to: '14:00' }] });
  const text = exportJSON();
  clearAll();
  assert.equal(importJSON(text), 1);
  assert.deepEqual(getState().days[D].away, [{ from: '13:00', to: '14:00' }]);
});
