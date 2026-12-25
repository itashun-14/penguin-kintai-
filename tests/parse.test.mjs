import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAttendance, parseScreens, mergeRows } from '../js/parse.js';

// 提供スクショをそのままテキストにしたもの
const SCREENSHOT_TEXT = `
タイムカード 勤務報告書
2026/09/01 - 2026/09/31
前月 翌月
9/1(火) 出勤 09:24 退勤 17:02
9/2(水) 出勤 08:56 退勤 15:00
9/3(木) 出勤 09:27 退勤 18:31
9/4(金) 出勤 09:59 退勤 15:17
9/5(土)
9/6(日)
9/7(月) 出勤 08:51 退勤 18:00
9/8(火) 出勤 10:50 退勤 17:03
9/9(水) 出勤 08:56 退勤 16:02
9/10(木) 出勤 09:01 退勤 17:19
ホーム ダイヤル 電話帳 履歴 ワンタッチ
`;

test('スクショのテキストから 9/1〜9/10 を取り出す(記録のない土日は出さない)', () => {
  const r = parseAttendance(SCREENSHOT_TEXT);
  assert.equal(r.year, 2026);
  assert.equal(r.month, 9);
  assert.equal(r.headerFound, true);
  assert.deepEqual(
    r.rows.map((x) => [x.date, x.in, x.out]),
    [
      ['2026-09-01', '09:24', '17:02'],
      ['2026-09-02', '08:56', '15:00'],
      ['2026-09-03', '09:27', '18:31'],
      ['2026-09-04', '09:59', '15:17'],
      ['2026-09-07', '08:51', '18:00'],
      ['2026-09-08', '10:50', '17:03'],
      ['2026-09-09', '08:56', '16:02'],
      ['2026-09-10', '09:01', '17:19'],
    ],
  );
  assert.ok(r.rows.every((x) => x.warnings.length === 0));
});

test('OCRの揺れ(全角・O/l混同・区切り違い・ラベル欠落)に耐える', () => {
  const r = parseAttendance(
    ['2026/09/01 - 2026/09/31', '９/１(火)  出勤 O9:24  退勤 l7;02', '9/2(水) 08.56 15:00'].join('\n'),
  );
  assert.deepEqual(
    r.rows.map((x) => [x.date, x.in, x.out]),
    [
      ['2026-09-01', '09:24', '17:02'],
      ['2026-09-02', '08:56', '15:00'],
    ],
  );
});

test('出勤のみ(勤務中)と、退勤のみ', () => {
  const r = parseAttendance('2026/09/01 - 2026/09/31\n9/11(金) 出勤 09:10\n9/14(月) 退勤 17:00');
  assert.deepEqual(r.rows[0], { date: '2026-09-11', in: '09:10', out: null, confidence: null, warnings: [] });
  assert.equal(r.rows[1].in, null);
  assert.equal(r.rows[1].out, '17:00');
  assert.ok(r.rows[1].warnings.some((w) => w.code === 'no-in'));
});

test('日付と時刻が別の行に分かれていても連結する(iPhoneのテキストコピー)', () => {
  const r = parseAttendance('2026/09/01 - 2026/09/31\n9/1(火)\n出勤 09:24\n退勤 17:02\n9/2(水)\n出勤 08:56\n退勤 15:00');
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[1].out, '15:00');
});

test('曜日が暦と合わない行・退勤が出勤より前の行に警告', () => {
  const r = parseAttendance('2026/09/01 - 2026/09/31\n9/1(水) 出勤 09:24 退勤 17:02\n9/2(水) 出勤 18:00 退勤 09:00');
  assert.ok(r.rows[0].warnings.some((w) => w.code === 'dow'));
  assert.ok(r.rows[1].warnings.some((w) => w.code === 'order'));
});

test('信頼度が低い行・画面端の行に警告(ぼやけた行の目印)', () => {
  const r = parseAttendance([
    { text: '2026/09/01 - 2026/09/31', confidence: 96 },
    { text: '9/10(木) 出勤 09:01 退勤 17:19', confidence: 93 },
    { text: '9/11(金) 出勤 09:00 退勤 17:00', confidence: 52, edge: true },
  ]);
  assert.equal(r.rows[0].warnings.length, 0);
  const codes = r.rows[1].warnings.map((w) => w.code);
  assert.ok(codes.includes('confidence') && codes.includes('edge'));
});

test('別の月・存在しない日付は無視して一覧で知らせる', () => {
  const r = parseAttendance('2026/09/01 - 2026/09/31\n3/1(火) 出勤 09:00 退勤 17:00\n9/31(木) 出勤 09:00 退勤 17:00\n9/2(水) 出勤 09:00 退勤 17:00');
  assert.equal(r.rows.length, 1);
  assert.equal(r.ignored.length, 2);
});

test('ヘッダーがない画像は、指定した年月で解釈する', () => {
  const r = parseAttendance('9/15(火) 出勤 09:00 退勤 17:00', { fallback: { year: 2026, month: 9 } });
  assert.equal(r.headerFound, false);
  assert.equal(r.rows[0].date, '2026-09-15');
  const none = parseAttendance('9/15(火) 出勤 09:00 退勤 17:00');
  assert.equal(none.rows.length, 0);
});

test('複数枚のスクショを日付ごとに統合(重なった日は情報が揃った方を採用)', () => {
  const a = parseAttendance('2026/09/01 - 2026/09/31\n9/1(火) 出勤 09:24 退勤 17:02\n9/2(水) 出勤 08:56').rows;
  const b = parseAttendance('2026/09/01 - 2026/09/31\n9/2(水) 出勤 08:56 退勤 15:00\n9/3(木) 出勤 09:27 退勤 18:31').rows;
  const merged = mergeRows(a, b);
  assert.deepEqual(merged.map((x) => x.date), ['2026-09-01', '2026-09-02', '2026-09-03']);
  assert.equal(merged[1].out, '15:00');
});

// ---------- 月の判定 ----------

const TODAY = '2026-12-25';
const DEC = { year: 2026, month: 12 };
const asLines = (text) => text.trim().split('\n').map((t) => ({ text: t, confidence: 90 }));
const brief = (rows) => rows.map((r) => `${r.date} ${r.in}-${r.out}`);
const TOP = '2026/09/01 - 2026/09/30\n9/8(火) 出勤 09:15 退勤 18:10\n9/9(水) 出勤 09:28 退勤 17:40';
const BOTTOM = '9/10(木) 出勤 09:00 退勤 17:50\n9/11(金) 出勤 09:12 退勤 17:05\n9/12(土) 休日';

test('見出しがない画像は、別の月を表示中でも行の日付から月を決めて知らせる', () => {
  const r = parseAttendance(BOTTOM, { fallback: DEC, today: TODAY });
  assert.deepEqual(brief(r.rows), ['2026-09-10 09:00-17:50', '2026-09-11 09:12-17:05']);
  assert.match(r.note, /2026年9月/);
  assert.equal(r.ignored.length, 0);
  // 表示中の月と同じなら、わざわざ知らせない
  assert.equal(parseAttendance(BOTTOM, { fallback: { year: 2026, month: 9 }, today: TODAY }).note, null);
});

test('年をまたぐときは近い過去の年になり、曜日がはっきり合う年を優先する', () => {
  const dec = '12/1(火) 出勤 09:00 退勤 17:00\n12/2(水) 出勤 09:00 退勤 17:00';
  assert.equal(parseAttendance(dec, { fallback: { year: 2027, month: 1 }, today: '2027-01-05' }).year, 2026);
  // 3月は12月から見て翌年の方が近いが、未来の勤怠はありえないので2026年
  assert.equal(parseAttendance('3/2 出勤 09:00 退勤 17:00', { fallback: DEC, today: TODAY }).year, 2026);
  // 2025/9/1 は月曜
  const y2025 = '9/1(月) 出勤 09:00 退勤 17:00\n9/2(火) 出勤 09:00 退勤 17:00';
  assert.equal(parseAttendance(y2025, { fallback: DEC, today: TODAY }).year, 2025);
  // 曜日1つの誤読では動かない
  assert.equal(parseAttendance('12/1(水) 出勤 09:00 退勤 17:00', { fallback: DEC, today: TODAY }).year, 2026);
});

test('見出しの月を誤読しても、行の日付が揃っていればそちらを使う', () => {
  const r = parseAttendance(`2026/08/01 - 2026/08/31\n${BOTTOM}`, { fallback: DEC, today: TODAY });
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[0].date, '2026-09-10');
  assert.match(r.note, /見出し/);
});

test('複数枚は選んだ順番に関係なく同じ結果になる', () => {
  const run = (...texts) => parseScreens(texts.map((t) => [asLines(t), asLines(t)]), { fallback: DEC, today: TODAY });
  const a = run(TOP, BOTTOM);
  const b = run(BOTTOM, TOP);
  assert.equal(a.rows.length, 4);
  assert.deepEqual(brief(a.rows), brief(b.rows));
  assert.deepEqual([b.ignored, b.notes], [[], []]);
  // どの画像にも見出しがなければ、判断した年月を知らせる
  assert.match(run(BOTTOM).notes[0], /2026年9月/);
});

// ---------- 日付の誤読 ----------

const SEP = '2026/09/01 - 2026/09/30\n';
const warned = (r) => r.warnings.some((w) => w.code === 'date');

test('日付が崩れた行を前の日に混ぜず、日付を推定して⚠を付ける', () => {
  const r = parseAttendance(`${SEP}9/1(火) 出勤 09:00 退勤 17:00\n9Z2(水) 出勤 09:30 退勤 18:00\n9/3(木) 出勤 08:45 退勤 16:00`);
  assert.deepEqual(brief(r.rows), ['2026-09-01 09:00-17:00', '2026-09-02 09:30-18:00', '2026-09-03 08:45-16:00']);
  assert.deepEqual(r.rows.map(warned), [false, true, false]);
  assert.equal(r.rows[0].warnings.length, 0);
});

test('休日の次の行の日付が崩れても、休日に時刻が入らない', () => {
  // 975(土) は実際の誤認識(9/5 の「/」が 7 に化けた)
  const r = parseAttendance(`${SEP}9/4(金) 出勤 09:10 退勤 17:45\n975(土) 休日\n9/6(H) 休日\n97(月) 出勤 09:02 退勤 18:20\n9/8(火) 出勤 09:15 退勤 18:10`);
  assert.deepEqual(brief(r.rows), ['2026-09-04 09:10-17:45', '2026-09-07 09:02-18:20', '2026-09-08 09:15-18:10']);
});

test('続けて崩れた行・最初や最後の行も、前後と曜日から推定する', () => {
  const r = parseAttendance(`${SEP}9T1(火) 出勤 09:01 退勤 17:01\n9/2(水) 出勤 09:02 退勤 17:02\n9 3 出勤 09:03 退勤 17:03\n??4(金) 出勤 09:04 退勤 17:04\n9/5(土) 休日\n9/6(日) 休日\n9.7(月) 出勤 09:07 退勤 17:07`);
  assert.deepEqual(brief(r.rows), [1, 2, 3, 4, 7].map((d) => `2026-09-0${d} 09:0${d}-17:0${d}`));
});

test('数字が英字に化けた日付を直す', () => {
  const r = parseAttendance('2026/12/01 - 2026/12/31\nl2/1(火) 出勤 09:00 退勤 17:00\n12/l0(木) 出勤 09:10 退勤 17:10');
  assert.deepEqual(brief(r.rows), ['2026-12-01 09:00-17:00', '2026-12-10 09:10-17:10']);
  // 罫線の「|」が付いても 19/1 とは読まない
  assert.equal(parseAttendance(`${SEP}|9/1(火) 出勤 09:00 退勤 17:00`).rows[0].date, '2026-09-01');
});

test('別の日付に読み違えた行は、前後が揃っていれば正しい日に戻す', () => {
  const r = parseAttendance(`${SEP}9/1(火) 出勤 09:01 退勤 17:00\n9/7(水) 出勤 09:02 退勤 17:00\n9/3(木) 出勤 09:03 退勤 17:00`);
  assert.deepEqual(brief(r.rows), ['2026-09-01 09:01-17:00', '2026-09-02 09:02-17:00', '2026-09-03 09:03-17:00']);
  assert.ok(warned(r.rows[1]));
});

test('推定の決め手がない行は、勝手に入れず「読み取れなかった行」に出す', () => {
  const r = parseAttendance(`${SEP}9/1(火) 出勤 09:00 退勤 17:00\n?8 出勤 09:30 退勤 18:00\n9/9(水) 出勤 08:45 退勤 16:00`);
  assert.equal(r.rows.length, 2);
  assert.deepEqual(r.ignored.map((x) => [x.reason, x.in, x.out]), [['日付が読み取れません', '09:30', '18:00']]);
});

test('2回の読み取りの片方で落ちた行も、もう片方で拾えていれば知らせない', () => {
  const good = asLines(`${SEP}9/1(火) 出勤 09:00 退勤 17:00\n9/8(火) 出勤 09:00 退勤 17:00`);
  const bad = asLines(`${SEP}9/1(火) 出勤 09:00 退勤 17:00\n?8 出勤 09:00 退勤 17:00`);
  assert.equal(parseScreens([[good, bad]], {}).ignored.length, 0);
  // どちらでも落ちた行は、同じ時刻の日がほかにあっても知らせる
  assert.equal(parseScreens([[bad, bad]], {}).ignored.length, 1);
});
