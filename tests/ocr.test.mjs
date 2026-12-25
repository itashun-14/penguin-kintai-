// 文字認識まわりの失敗のしかた。Tesseract.js とブラウザの機能は偽物に差し替えて確かめる
import test from 'node:test';
import assert from 'node:assert/strict';

console.error = () => {}; // 失敗の記録は意図したものなので出さない
globalThis.window = {};
globalThis.document = {
  hidden: false,
  createElement: () => ({ getContext: () => ({ fillRect() {}, drawImage() {} }) }),
};
globalThis.createImageBitmap = async (f) => {
  if (f.broken) throw new Error('The source image could not be decoded.');
  return { width: 1170, height: 2000 };
};
const { recognizeFiles } = await import('../js/ocr.js');

const never = () => new Promise(() => {});
const TEXT = ['2026/09/01 - 2026/09/30', '9/1(火) 出勤 09:24 退勤 17:02'];
const fakeWorker = (over = {}) => ({
  setParameters: async () => {},
  recognize: async () => ({ data: { lines: TEXT.map((text) => ({ text, confidence: 90, bbox: { y1: 100 } })) } }),
  terminate: async () => {},
  ...over,
});
const use = (createWorker) => (window.Tesseract = { createWorker });
const run = (files = [{}]) => recognizeFiles(files, () => {}, { year: 2026, month: 12 });
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

test('文字データの取得に失敗したら待ち続けずに知らせ、次はやり直せる', async () => {
  use((_l, _o, opt) => {
    queueMicrotask(() => opt.errorHandler('Error: Network error while fetching jpn.traineddata.gz'));
    return never(); // 本物も、この失敗では返ってこない
  });
  await assert.rejects(run(), /ダウンロードできませんでした/);
  use(async () => fakeWorker());
  assert.equal((await run()).rows[0].date, '2026-09-01');
});

test('読み取り中に失敗したら認識エンジンを捨てて、次は作り直す', async () => {
  let terminated = 0;
  let created = 0;
  const broken = fakeWorker({ recognize: () => Promise.reject('RuntimeError: memory'), terminate: async () => (terminated += 1) });
  const reuse = fakeWorker();
  use(async () => ((created += 1), created === 1 ? broken : reuse));
  const fresh = await import('../js/ocr.js?reset');
  const go = () => fresh.recognizeFiles([{}], () => {}, { year: 2026, month: 12 });
  await assert.rejects(go(), (e) => e instanceof Error && /途中で止まりました/.test(e.message));
  await flush();
  assert.equal(terminated, 1);
  assert.equal((await go()).rows.length, 1);
  assert.equal(created, 2);
});

test('進まないまま時間が過ぎたら中止する。裏に回している間は数えない', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  use(never);
  const { recognizeFiles: rec } = await import('../js/ocr.js?stall');
  let error = null;
  rec([{}], () => {}, { year: 2026, month: 12 }).catch((e) => (error = e));
  await flush();
  document.hidden = true;
  t.mock.timers.tick(300_000);
  await flush();
  assert.equal(error, null);
  document.hidden = false;
  t.mock.timers.tick(89_000);
  await flush();
  assert.equal(error, null);
  t.mock.timers.tick(1_000);
  await flush();
  assert.match(error.message, /進まないため中止しました/);
});

test('開けない画像があっても残りは読み取り、全部だめなら日本語で理由を返す', async () => {
  use(async () => fakeWorker());
  const r = await run([{ broken: true }, {}]);
  assert.equal(r.rows.length, 1);
  assert.match(r.notes[0], /1枚目は画像を開けませんでした/);
  await assert.rejects(run([{ broken: true }]), /画像を開けませんでした/);
});
