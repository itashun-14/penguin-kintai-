// スクショの文字認識(端末内)。Tesseract.js を初回だけCDNから読み込む。画像は外部に送信されない。
import { parseScreens } from './parse.js';

const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
const TARGET_WIDTH = 1400; // 検証で最も安定した幅(小さい画像は拡大して読む)
const MAX_WIDTH = 1800;
const MIN_USABLE_WIDTH = 500;

const LOAD_STALL_SEC = 90; // 準備(ダウンロード)が進まないとき、あきらめるまでの秒数
const READ_STALL_SEC = 60; // 読み取りが進まないとき、あきらめるまでの秒数

const MSG_DOWNLOAD = '文字認識のデータをダウンロードできませんでした。電波の良い場所でもう一度お試しください';
const MSG_LOAD_STALL = '文字認識の準備が進まないため中止しました。電波の良い場所でもう一度お試しください';
const MSG_READ_FAIL = '読み取りが途中で止まりました。もう一度お試しください';

let workerPromise = null;
let onProgress = () => {};

function loadScript() {
  if (window.Tesseract) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = TESSERACT_URL;
    s.onload = resolve;
    s.onerror = () => {
      s.remove();
      reject(new Error(MSG_DOWNLOAD));
    };
    document.head.append(s);
  });
}

async function startWorker() {
  await loadScript();
  return new Promise((resolve, reject) => {
    // 文字データの取得に失敗しても createWorker は返ってこないため、errorHandler で失敗を受け取る
    const fail = (e) => {
      console.error(e);
      reject(new Error(MSG_DOWNLOAD));
    };
    window.Tesseract.createWorker(['jpn', 'eng'], 1, { logger: (m) => onProgress(m), errorHandler: fail }).then(resolve, fail);
  });
}

function getWorker() {
  workerPromise ??= startWorker();
  return workerPromise;
}

/** 使えなくなった認識エンジンを捨てる。次に読み込むときは最初から準備し直す */
function resetWorker() {
  workerPromise?.then((w) => w.terminate()).catch(() => {});
  workerPromise = null;
}

/**
 * 進み具合の知らせが一定時間なければ失敗にする見張り。
 * アプリを裏に回している間は数えない(スマホでは処理ごと止まるため)。
 */
function createWatchdog() {
  let idle = 0;
  let limit = LOAD_STALL_SEC;
  let message = MSG_LOAD_STALL;
  let timer;
  const stalled = new Promise((_, reject) => {
    timer = setInterval(() => {
      if (document.hidden) return;
      idle += 1;
      if (idle >= limit) reject(new Error(message));
    }, 1000);
  });
  stalled.catch(() => {}); // 見張りだけが残ったときに未処理エラーにしない
  return {
    alive: () => (idle = 0),
    reading: () => {
      idle = 0;
      limit = READ_STALL_SEC;
      message = MSG_READ_FAIL;
    },
    race: (p) => Promise.race([p, stalled]),
    stop: () => clearInterval(timer),
  };
}

/** 画像を読みやすい大きさに整えて canvas にする */
export async function prepareImage(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const scale =
    bmp.width < TARGET_WIDTH ? TARGET_WIDTH / bmp.width : bmp.width > MAX_WIDTH ? MAX_WIDTH / bmp.width : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const originalWidth = bmp.width;
  bmp.close?.();
  return { canvas, originalWidth };
}

/**
 * 複数枚のスクショを読み取り、日付ごとに統合した結果を返す。
 * @param {File[]} files
 * @param {(p:{phase:'load'|'read', index:number, total:number, ratio:number}) => void} progress
 * @param {{year:number, month:number}} fallback 画像から年月がわからないときに使う年月(表示中の月)
 */
export async function recognizeFiles(files, progress, fallback) {
  const total = files.length;
  const watchdog = createWatchdog();
  let phase = 'load';
  let index = 0;
  onProgress = (m) => {
    watchdog.alive();
    if (m.status === 'recognizing text') progress({ phase: 'read', index, total, ratio: m.progress });
    else if (/loading|initializing/.test(m.status)) progress({ phase, index, total, ratio: m.progress ?? 0 });
  };
  progress({ phase: 'load', index: 0, total, ratio: 0 });

  const screens = [];
  const notes = [];
  try {
    const worker = await watchdog.race(getWorker());
    phase = 'read';
    watchdog.reading();

    for (index = 0; index < total; index++) {
      let image;
      try {
        image = await prepareImage(files[index]);
      } catch (e) {
        console.error(e);
        notes.push(`${index + 1}枚目は画像を開けませんでした。スクリーンショット(PNG・JPEG)を選んでください`);
        screens.push([]);
        continue;
      }
      const { canvas, originalWidth } = image;
      if (originalWidth < MIN_USABLE_WIDTH) {
        notes.push(`${index + 1}枚目は画像が小さい(幅${originalWidth}px)ため、読み取れない場合があります`);
      }
      // 分割モードを2通り試して、日付ごとに信頼できる方を採る
      const passes = [];
      for (const psm of ['6', '4']) {
        const data = await watchdog.race(
          worker
            .setParameters({ tessedit_pageseg_mode: psm })
            .then(() => worker.recognize(canvas))
            .then((r) => r.data)
            .catch((e) => {
              console.error(e);
              throw new Error(MSG_READ_FAIL);
            }),
        );
        passes.push(
          data.lines.map((l) => ({
            text: l.text.trim(),
            confidence: l.confidence,
            edge: l.bbox.y1 > canvas.height * 0.9, // 下部のタブバーに近い行
          })),
        );
      }
      screens.push(passes);
    }
  } catch (e) {
    resetWorker();
    throw e;
  } finally {
    watchdog.stop();
  }

  if (screens.every((passes) => !passes.length)) {
    throw new Error('画像を開けませんでした。スクリーンショット(PNG・JPEG)を選んでください');
  }
  const result = parseScreens(screens, { fallback });
  return { ...result, notes: [...notes, ...result.notes] };
}
