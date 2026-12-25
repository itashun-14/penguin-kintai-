// 文字認識の結果(またはコピペしたテキスト)から、日ごとの出勤・退勤を取り出す。
// 入力例: "9/1(火) 出勤 09:24 退勤 17:02"
import { toMin, daysInMonth, weekdayOf, todayString, WEEKDAY_JA } from './calc.js';
import { ymd } from './holidays.js';

const LOW_CONFIDENCE = 75;

// 全角→半角 / OCRが混同しやすい記号の整理
function normalize(text) {
  return text
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[：﹕]/g, ':')
    .replace(/[／⁄]/g, '/')
    .replace(/（/g, '(')
    .replace(/）/g, ')');
}

const DIGIT_FIX = { O: '0', o: '0', D: '0', I: '1', l: '1', '|': '1', S: '5' };
const fixDigits = (s) => s.replace(/[OoDIl|S]/g, (c) => DIGIT_FIX[c]);

const HEADER_RE = /(\d{4})\s*[/.\-年]\s*(\d{1,2})/;
const DATE_RE = /(?<![\d:/])(\d{1,2})\s*\/\s*(\d{1,2})(?![\d:/])/;
// 数字が英字に化けた日付("12/l" など)も拾う
const LOOSE_DATE_RE = /(?<![\d:/])([0-9OoDIl|S]{1,2})\s*\/\s*([0-9OoDIl|S]{1,2})(?![\d:/])/;
const DOW_RE = /\(\s*([日月火水木金土])\s*\)/;
const TIME_RE = /(?<![\d:])([0-9OoDIl|S]{1,2})\s*[:;.]\s*([0-9OoDIl|S]{2})(?![\d:])/g;

// ---------- 年月の判定 ----------

/** 「2026/09/01 - …」のような見出しから年月を得る。なければ null */
function findHeader(lines) {
  for (const l of lines) {
    const h = HEADER_RE.exec(l.text);
    if (h && Number(h[2]) >= 1 && Number(h[2]) <= 12) return { year: Number(h[1]), month: Number(h[2]) };
  }
  return null;
}

/** 月だけわかっているとき、いつの年かを決める。未来を避けて基準に近い年を選び、曜日がはっきり合う年があればそちら */
function pickYear(month, days, base, today) {
  const dist = (y) => Math.abs((y - base.year) * 12 + month - base.month);
  const isFuture = (y) => dist(y) > 0 && ymd(y, month, 1) > today;
  const score = (y) =>
    days.filter((x) => x.d <= daysInMonth(y, month) && x.dow === WEEKDAY_JA[weekdayOf(ymd(y, month, x.d))]).length;
  const years = [base.year, base.year - 1, base.year + 1].sort((a, b) => isFuture(a) - isFuture(b) || dist(a) - dist(b));
  // 曜日1つの誤読では動かないよう、2つ以上多く合うときだけ入れ替える
  return years.reduce((best, y) => (score(y) >= score(best) + 2 ? y : best));
}

/**
 * 画像の年月を決める。見出しがあればそれを使い、なければ行の日付(9/1, 9/2 …)の多数決で決める。
 * @returns {{year:number|null, month:number|null, note:string|null}} note は利用者に確かめてほしいときの説明
 */
function decideMonth(lines, header, bases, today) {
  const votes = new Map(); // 月 → その月として読めた日
  for (const l of lines) {
    const m = DATE_RE.exec(l.text);
    if (!m) continue;
    const month = Number(m[1]);
    const d = Number(m[2]);
    if (month < 1 || month > 12 || d < 1 || d > 31) continue;
    if (!votes.has(month)) votes.set(month, []);
    votes.get(month).push({ d, dow: DOW_RE.exec(l.text)?.[1] ?? null });
  }
  const rank = (month) => {
    const i = bases.findIndex((b) => b.month === month);
    return i < 0 ? bases.length : i;
  };
  const [top] = [...votes].sort((a, b) => b[1].length - a[1].length || rank(a[0]) - rank(b[0]));

  if (header) {
    // 見出しの月の日付が1つもなく、別の月の日付が並んでいるなら、見出しの方を誤読とみなす
    if (!top || votes.has(header.month) || top[1].length < 2) return { ...header, note: null };
    const year = pickYear(top[0], top[1], header, today);
    return { year, month: top[0], note: `見出しの年月と日付が合わないため、日付から${year}年${top[0]}月と判断しました` };
  }
  if (!bases.length) return { year: null, month: null, note: null };
  if (!top) return { ...bases[0], note: null };

  const [month, days] = top;
  const base = bases.find((b) => b.month === month);
  const year = pickYear(month, days, base ?? bases[0], today);
  if (base?.year === year) return { ...base, note: null };
  return { year, month, note: `年月の見出しが写っていないため、日付から${year}年${month}月と判断しました` };
}

// ---------- 日付が読めない行の扱い ----------

const hasTime = (text) => text.search(TIME_RE) >= 0;
const labelsWithTime = (text) => ({
  in: /出\s*勤/.test(text) && hasTime(text),
  out: /退\s*勤/.test(text) && hasTime(text),
});

/** 日付は読めないが、前の日の続きではなく新しい日の行に見えるか("9Z2(水) 出勤 …" など) */
function looksLikeNewDay(text, last) {
  const dow = DOW_RE.exec(text);
  if (dow && /\d/.test(text.slice(0, dow.index))) return true;
  if (!last) return false;
  const before = last.parts.join(' ');
  if (dow && (DOW_RE.test(before) || hasTime(before))) return true;
  if (!hasTime(text)) return false;
  const start = Math.min(...[text.search(/[出退]/), text.search(TIME_RE)].filter((i) => i >= 0));
  if (/\d/.test(text.slice(0, start))) return true;
  const a = labelsWithTime(before);
  const b = labelsWithTime(text);
  return (a.in && b.in) || (a.out && b.out);
}

/** "975(土)"(9/5) や "914(月)"(9/14) のように「/」が崩れた日付から、曜日が合う日の候補を出す */
function brokenDateHints(text, dow, year, month) {
  if (!dow) return [];
  const m = new RegExp(`(?<!\\d)0?${month}\\s*([^(]{1,4}?)\\s*\\(`).exec(text);
  if (!m) return [];
  const tail = m[1].replace(/\s/g, '');
  const days = [tail, tail.slice(1)]
    .filter((t) => /^[0-9OoDIl|S]{1,2}$/.test(t))
    .map((t) => Number(fixDigits(t)))
    .filter((d) => d >= 1 && d <= daysInMonth(year, month) && WEEKDAY_JA[weekdayOf(ymd(year, month, d))] === dow);
  return [...new Set(days)];
}

/**
 * 日付が読めなかった行(day が null)の日付を、前後の行と曜日から推定して guess に入れる。
 * 決め手がなければ何も入れない。
 */
function guessDates(records, year, month) {
  const lastDay = daysInMonth(year, month);
  const dowAt = (d) => WEEKDAY_JA[weekdayOf(ymd(year, month, d))];
  const anchors = records.filter((r) => r.day);
  const ascending = anchors.every((r, i) => i === 0 || r.day > anchors[i - 1].day);

  for (let i = 0; i < records.length; i++) {
    if (records[i].day) continue;
    let j = i;
    while (j < records.length && !records[j].day) j++;
    const run = records.slice(i, j);
    const prev = ascending ? records[i - 1]?.day : undefined;
    const next = ascending ? records[j]?.day : undefined;
    i = j;

    let lo = prev ?? 0;
    let hi = next ?? lastDay + 1;
    // 前後の日付の間が、読めなかった行の数とちょうど同じなら順に当てはまる
    if (prev && next && hi - lo - 1 === run.length && run.every((r, k) => !r.dow || r.dow === dowAt(lo + 1 + k))) {
      run.forEach((r, k) => (r.guess = lo + 1 + k));
      continue;
    }
    // そうでなければ、崩れた日付の候補か曜日で決める。後ろの日付しかないときは後ろから数える
    const backward = !prev && !!next;
    for (const r of backward ? [...run].reverse() : run) {
      const inGap = (d) => d > lo && d < hi;
      let days = r.hints.filter(inGap);
      if (!days.length && r.dow && !r.orig && (prev || next)) {
        days = Array.from({ length: lastDay }, (_, k) => k + 1).filter((d) => inGap(d) && dowAt(d) === r.dow);
        if (!(prev && next)) days = days.slice(...(backward ? [-1] : [0, 1])); // 片側だけなら一番近い日
      }
      if (days.length !== 1) continue;
      [r.guess] = days;
      if (backward) hi = r.guess;
      else lo = r.guess;
    }
  }
}

// ---------- 行の読み取り ----------

/** 1日分の文字から出勤・退勤を取り出す。「出勤/退勤」の文字があればそれで、なければ並び順で振り分ける */
function readTimes(text) {
  const warnings = [];
  const found = [];
  let prevEnd = 0;
  for (const t of text.matchAll(TIME_RE)) {
    const hh = Number(fixDigits(t[1]));
    const mm = Number(fixDigits(t[2]));
    const between = text.slice(prevEnd, t.index);
    prevEnd = t.index + t[0].length;
    if (Number.isNaN(hh) || Number.isNaN(mm) || hh > 29 || mm > 59) {
      warnings.push({ code: 'time', message: `時刻「${t[0]}」が読み取れません` });
      continue;
    }
    const label = /退/.test(between) ? 'out' : /出/.test(between) ? 'in' : null;
    found.push({ label, value: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}` });
  }
  if (found.length > 2) warnings.push({ code: 'extra', message: '時刻が3つ以上見つかりました' });

  let tin = null;
  let tout = null;
  const unlabeled = [];
  for (const f of found.slice(0, 2)) {
    if (f.label === 'in' && tin === null) tin = f.value;
    else if (f.label === 'out' && tout === null) tout = f.value;
    else unlabeled.push(f.value);
  }
  for (const v of unlabeled) {
    if (tin === null) tin = v;
    else if (tout === null) tout = v;
  }
  return { in: tin, out: tout, warnings };
}

const toLines = (input) =>
  (typeof input === 'string' ? input.split(/\r?\n/).map((text) => ({ text })) : input)
    .map((l) => ({ ...l, text: normalize(l.text ?? '') }))
    .filter((l) => l.text.trim());

/**
 * @param {string | Array<{text:string, confidence?:number, edge?:boolean}>} input
 * @param {{fallback?: {year:number, month:number}, known?: Array<{year:number, month:number}>,
 *   header?: {year:number, month:number}, today?: string}} [opts]
 *   fallback: 画面で表示中の年月 / known: 一緒に選ばれた他の画像の年月 / header: 同じ画像の別の読み取りで見つかった見出し
 * @returns {{year:number|null, month:number|null, headerFound:boolean, note:string|null, rows:Array, ignored:Array}}
 *   rows: {date, in, out, confidence, warnings:[{code,message}]} / ignored: {raw, reason, in, out}
 */
export function parseAttendance(input, opts = {}) {
  const lines = toLines(input);

  // 1. 年月を決める(年つきの日付行はヘッダー扱いにして本文から除く)
  const ownHeader = findHeader(lines);
  const bodyLines = lines.filter((l) => !HEADER_RE.test(l.text));
  const bases = [...(opts.known ?? []), opts.fallback].filter(Boolean);
  const { year, month, note } = decideMonth(bodyLines, ownHeader ?? opts.header ?? null, bases, opts.today ?? todayString());

  // 2. 日付を含む行ごとにレコードを作り、続く行(時刻が別の行に出た場合)を連結。
  //    日付が崩れた行は前の日に混ぜず、別のレコードとして残す
  const inMonth = (m, d) => m === month && d >= 1 && d <= daysInMonth(year, month);
  const records = [];
  for (const l of bodyLines) {
    const dates = [DATE_RE.exec(l.text), LOOSE_DATE_RE.exec(l.text)]
      .filter((x) => x && /\d/.test(x[0]))
      .map((x) => ({ m: Number(fixDigits(x[1])), d: Number(fixDigits(x[2])), end: x.index + x[0].length }));
    const dow = DOW_RE.exec(l.text)?.[1] ?? null;
    const last = records[records.length - 1];
    if (dates.length) {
      const ok = dates.filter((x) => inMonth(x.m, x.d));
      const date = ok.find((x) => dow === WEEKDAY_JA[weekdayOf(ymd(year, month, x.d))]) ?? ok[0] ?? dates[0];
      records.push({ m: date.m, d: date.d, dow, parts: [l.text.slice(date.end)], lines: [l] });
    } else if (looksLikeNewDay(l.text, last)) {
      const start = l.text.search(DOW_RE);
      records.push({ m: null, d: null, dow, parts: [start >= 0 ? l.text.slice(start) : l.text], lines: [l] });
    } else if (last) {
      last.parts.push(l.text);
      last.lines.push(l);
    }
  }

  // 3. 日付が読めなかった行・曜日が合わない行の日付を、前後の並びから推定する
  if (month !== null && year !== null) {
    const mismatch = (r) => r.dow && r.dow !== WEEKDAY_JA[weekdayOf(ymd(year, month, r.d))];
    for (const r of records) {
      r.day = inMonth(r.m, r.d) ? r.d : null;
      r.hints = r.m === null ? brokenDateHints(r.lines[0].text, r.dow, year, month) : [];
    }
    const valid = records.filter((r) => r.day);
    const suspects = valid.filter(mismatch);
    // 大半の曜日が合っているときだけ、合わない行を日付の誤読として扱う
    if (suspects.length < valid.length - suspects.length) {
      for (const r of suspects) {
        r.orig = r.day;
        r.day = null;
      }
    }
    guessDates(records, year, month);
  }

  const rows = [];
  const ignored = [];
  for (const rec of records) {
    const text = rec.parts.join(' ');
    const times = readTimes(text);
    const raw = rec.m === null ? rec.lines[0].text.trim().slice(0, 30) : `${rec.m}/${rec.d}`;
    const skip = (reason) => ignored.push({ raw, reason, in: times.in, out: times.out });
    if (month === null || year === null) {
      skip('年月がわかりません');
      continue;
    }
    const readable = rec.m === null || inMonth(rec.m, rec.d);
    if (!readable) {
      skip(`${month}月の日付として読めません`);
      continue;
    }
    const day = rec.day ?? rec.guess ?? rec.orig ?? null;
    if (times.in === null && times.out === null) continue; // 記録のない日(休みなど)
    if (day === null) {
      skip('日付が読み取れません');
      continue;
    }

    const date = ymd(year, month, day);
    const warnings = times.warnings;
    if (!rec.day && rec.guess && rec.guess !== rec.orig) {
      warnings.push({ code: 'date', message: `日付がはっきり読めず、${month}/${day}と推定しました` });
    }
    if (times.in !== null && times.out !== null && toMin(times.out) <= toMin(times.in)) {
      warnings.push({ code: 'order', message: '退勤が出勤より前になっています' });
    }
    if (times.in === null) warnings.push({ code: 'no-in', message: '出勤時刻がありません' });

    // 曜日の照合: 読み取った(火)などが実際の曜日と違えば日付の誤読を疑う
    const dow = rec.dow ?? DOW_RE.exec(text)?.[1];
    if (dow && dow !== WEEKDAY_JA[weekdayOf(date)]) {
      warnings.push({ code: 'dow', message: `曜日が合いません(画像:${dow} / 暦:${WEEKDAY_JA[weekdayOf(date)]})` });
    }

    const confs = rec.lines.map((l) => l.confidence).filter((c) => typeof c === 'number');
    const confidence = confs.length ? Math.min(...confs) : null;
    if (confidence !== null && confidence < LOW_CONFIDENCE) {
      warnings.push({ code: 'confidence', message: `読み取りの自信が低めです(${Math.round(confidence)}%)` });
    }
    if (rec.lines.some((l) => l.edge)) {
      warnings.push({ code: 'edge', message: '画面の端で見切れている可能性があります' });
    }

    rows.push({ date, in: times.in, out: times.out, confidence, warnings });
  }

  return { year, month, headerFound: ownHeader !== null, note, rows, ignored };
}

/**
 * 複数枚のスクショの読み取り結果をまとめる。先に全部の画像から見出しを探すので、選んだ順番には左右されない。
 * @param {Array<Array<Array<{text:string, confidence?:number, edge?:boolean}>>>} screens 画像ごとの[読み取り1, 読み取り2, …]
 * @param {{fallback?: {year:number, month:number}, today?: string}} [opts]
 */
export function parseScreens(screens, opts = {}) {
  const headers = screens.map((passes) => passes.map((p) => findHeader(toLines(p))).find(Boolean) ?? null);
  const known = headers.filter(Boolean);
  const all = [];
  const ignored = [];
  const notes = new Set();

  screens.forEach((passes, i) => {
    const results = passes.map((p) => parseAttendance(p, { ...opts, known, header: headers[i] ?? undefined }));
    const merged = mergeRows(...results.map((r) => r.rows));
    all.push(merged);

    const note = results.find((r) => r.note)?.note;
    if (note) notes.add(screens.length > 1 ? `${i + 1}枚目は、${note}` : note);

    // 片方の読み取りで落ちた行も、もう片方で拾えていれば知らせない
    const key = (r) => `${r.in}-${r.out}`;
    const lost = new Map();
    for (const r of results) {
      const left = new Map();
      for (const m of merged) left.set(key(m), (left.get(key(m)) ?? 0) + 1);
      for (const row of r.rows) left.set(key(row), (left.get(key(row)) ?? 0) - 1);
      for (const ig of r.ignored) {
        if (ig.in === null && ig.out === null) continue;
        const n = left.get(key(ig)) ?? 0;
        left.set(key(ig), n - 1);
        if (n <= 0 && !lost.has(`${key(ig)} ${ig.raw}`)) lost.set(`${key(ig)} ${ig.raw}`, ig);
      }
    }
    ignored.push(...lost.values());
  });

  return { rows: mergeRows(...all), ignored, notes: [...notes] };
}

/**
 * 複数枚のスクショから得た行を日付ごとに統合する。
 * 同じ日が重なったら、警告が少なく・時刻が揃っている方を採用。
 */
export function mergeRows(...rowLists) {
  const score = (r) => (r.in ? 1 : 0) + (r.out ? 1 : 0) - r.warnings.length * 0.5;
  const byDate = new Map();
  for (const r of rowLists.flat()) {
    const cur = byDate.get(r.date);
    if (!cur || score(r) >= score(cur)) byDate.set(r.date, r);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
