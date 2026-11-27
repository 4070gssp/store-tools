// ===== 廃棄ロス管理(ラベル読取版) Apps Script =====
// スクリプト プロパティに GEMINI_API_KEY を設定してください。
// JANスキャンの記録はGeminiを呼ばずにそのまま書き込みます(トークン消費なし)。
// (推奨)スクリプト プロパティに APP_TOKEN を設定すると、合言葉が一致する送信だけ受け付けます。
var SHEET_NAME = '廃棄記録_ラベル';
var APP_TOKEN = '4qNAzmCdYeZZ43cxUbubeSBq'; // 合言葉。ツール作成時に自動で入ります(空ならスクリプト プロパティ APP_TOKEN を使用)
var STORE_SEED = []; // 店舗マスタの初期値(ツール作成時に自動で入ります。空ならA店〜W店)
var MASTER_SHEET = '店舗マスタ';
var ADMIN_SHEET = '管理設定';
var VERSION = 3;
var HEADERS = ['日時', '店舗', '区分', 'JAN', '商品名', '税抜価格', 'グラム単価', '単価基準', '数量', '廃棄額(税抜)', '店舗コード'];
var GEMINI_MODEL = 'gemini-2.5-flash'; // 必要に応じて新しいモデル名に変更

var PROMPT =
  'この画像は日本のスーパーの商品ラベル(惣菜・精肉・鮮魚などの値札シールや棚札)です。' +
  '印字内容を読み取り、次のキーを持つJSONだけを返してください。説明文は不要です。\n' +
  'name: 商品名(品名)。改行は半角スペースに置き換える。読めなければ null\n' +
  'priceExTax: 税抜(本体)価格の数値。記載がなければ null\n' +
  'priceInTax: 税込価格の数値。記載がなければ null\n' +
  'unitPrice: グラム単価の数値(例「100g当り 198円」なら 198)。記載がなければ null\n' +
  'unitBasis: グラム単価の基準量。"100g" "10g" "1g" "1kg" のいずれか。記載がなければ null\n' +
  'weight: 内容量(g)の数値。記載がなければ null\n' +
  'discountedPrice: 値引シールが貼られている場合の値引後価格の数値。なければ null\n' +
  '価格は値引前の元の印字価格を使い、数値はカンマや円記号を除いた数字のみにしてください。';

function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    if (data.action === 'admin') return json_(handleAdmin_(data)); // 本部画面(管理パスワードで認証)
    var token = APP_TOKEN || PropertiesService.getScriptProperties().getProperty('APP_TOKEN');
    if (token && data.token !== token) {
      return json_({ result: 'error', code: 'unauthorized', message: 'unauthorized' });
    }
    if (data.action === 'ping') {
      return json_({ result: 'success', sheet: SHEET_NAME,
        gemini: !!PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY') });
    }
    if (data.action === 'ocr') {
      return json_({ result: 'success', label: readLabel_(data.image, data.mimeType || 'image/jpeg') });
    }
    appendRecord_(data);
    return json_({ result: 'success' });
  } catch (err) {
    return json_({ result: 'error', message: String(err && err.message || err) });
  }
}

function appendRecord_(d) {
  // 再送信で同じ記録が二重に入らないよう、送信IDを6時間記憶して重複を無視
  var cache = CacheService.getScriptCache();
  if (d.id && cache.get('rec_' + d.id)) return;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (d.id && cache.get('rec_' + d.id)) return;
    writeRow_(d);
    if (d.id) cache.put('rec_' + d.id, '1', 21600);
  } finally {
    lock.releaseLock();
  }
}

function writeRow_(d) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange('D:D').setNumberFormat('@'); // JANの先頭0や桁落ちを防ぐ
  } else if (!sheet.getRange(1, 11).getValue()) {
    sheet.getRange(1, 11).setValue('店舗コード'); // 旧バージョンのシートに列を追加
  }
  var blank = function (v) { return v === null || v === undefined ? '' : v; };
  var hasUnit = d.unitPrice !== null && d.unitPrice !== undefined && d.unitPrice !== '';
  sheet.appendRow([
    new Date(d.timestamp), d.store, d.type || 'ラベル', blank(d.jan) === '' ? '' : String(d.jan),
    blank(d.name), blank(d.priceExTax),
    hasUnit ? d.unitPrice : '', hasUnit ? d.unitBasis : '',
    d.quantity, blank(d.amount), blank(d.storeCode)
  ]);
}

function readLabel_(b64, mime) {
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('GEMINI_API_KEY が未設定です');
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODEL + ':generateContent';
  var payload = {
    contents: [{ parts: [ { text: PROMPT }, { inline_data: { mime_type: mime, data: b64 } } ] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      // 思考(thinking)をオフにして料金を抑える。精度が足りなければこの行を削除
      thinkingConfig: { thinkingBudget: 0 }
    }
  };
  var res = UrlFetchApp.fetch(url, {
    method: 'post', contentType: 'application/json',
    headers: { 'x-goog-api-key': key.trim() },
    payload: JSON.stringify(payload), muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('Gemini API error ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300));
  }
  var body = JSON.parse(res.getContentText());
  var text = body.candidates[0].content.parts[0].text;
  text = text.replace(/^\s*```(json)?/i, '').replace(/```\s*$/, '');
  return JSON.parse(text);
}

// GET:動作確認と、ツール起動時の店舗マスタ取得(書き込みは一切しない)
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action === 'config') {
    var token = APP_TOKEN || PropertiesService.getScriptProperties().getProperty('APP_TOKEN');
    if (token && p.token !== token) return json_({ result: 'error', code: 'unauthorized' });
    return json_({ result: 'success', version: VERSION, stores: readStores_() });
  }
  return json_({ result: 'success', message: 'running', version: VERSION, sheet: SHEET_NAME });
}

/* ---------- 本部画面 ---------- */
function handleAdmin_(data) {
  var cache = CacheService.getScriptCache();
  var fails = Number(cache.get('admin_fail') || 0);
  if (fails >= 20) return { result: 'error', code: 'locked', message: '失敗が続いたため10分間ロック中です' };
  if (!data.password || data.password !== adminPassword_()) {
    cache.put('admin_fail', String(fails + 1), 600);
    return { result: 'error', code: 'unauthorized', message: 'パスワードが違います' };
  }
  if (data.op === 'save') {
    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try { writeStores_(data.stores || []); } finally { lock.releaseLock(); }
  }
  return { result: 'success', version: VERSION, stores: readStores_(), counts: counts_() };
}

function storeCode_(n) { return 'S' + (n < 10 ? '0' : '') + n; }

function masterSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(MASTER_SHEET);
  if (!sh) {
    sh = ss.insertSheet(MASTER_SHEET);
    var names = STORE_SEED.length ? STORE_SEED
      : 'ABCDEFGHIJKLMNOPQRSTUVW'.split('').map(function (c) { return c + '店'; });
    var rows = [['並び', '店舗コード', '店舗名', '状態']].concat(names.map(function (n, i) {
      return [i + 1, storeCode_(i + 1), n, '受付中'];
    }));
    sh.getRange(1, 1, rows.length, 4).setValues(rows);
    sh.setFrozenRows(1);
  }
  return sh;
}

function readStores_() {
  var v = masterSheet_().getDataRange().getValues().slice(1);
  return v.filter(function (r) { return String(r[1]).trim() !== ''; })
    .map(function (r) {
      return { order: Number(r[0]) || 0, code: String(r[1]).trim(), name: String(r[2]).trim(), active: String(r[3]).trim() !== '停止' };
    })
    .sort(function (a, b) { return a.order - b.order; });
}

function writeStores_(list) {
  var seen = {};
  var rows = list.map(function (s, i) {
    var code = String(s.code || '').trim(), name = String(s.name || '').trim();
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(code)) throw new Error('店舗コードが不正です: ' + code);
    if (seen[code]) throw new Error('店舗コードが重複しています: ' + code);
    if (!name || name.length > 40) throw new Error('店舗名は1〜40文字にしてください(' + code + ')');
    seen[code] = true;
    return [i + 1, code, name, s.active === false ? '停止' : '受付中'];
  });
  var sh = masterSheet_();
  var last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, 4).clearContent();
  if (rows.length) sh.getRange(2, 1, rows.length, 4).setValues(rows);
}

function adminPassword_() {
  var props = PropertiesService.getScriptProperties();
  var pw = props.getProperty('ADMIN_PASSWORD');
  if (!pw) {
    pw = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    props.setProperty('ADMIN_PASSWORD', pw);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sh = ss.getSheetByName(ADMIN_SHEET) || ss.insertSheet(ADMIN_SHEET);
    sh.getRange(1, 1, 3, 2).setValues([
      ['本部画面のパスワード', pw],
      ['変更方法', 'Apps Script「プロジェクトの設定」→スクリプト プロパティ ADMIN_PASSWORD を書き換え(このシートは自動更新されません)'],
      ['注意', 'このスプレッドシートを共有する相手にもパスワードが見えます']
    ]);
  }
  return pw;
}

// 店舗コード別の記録件数(本日・直近7日)。店舗コードが無い古い行は店舗名で照合
function counts_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAME);
  var out = {};
  if (!sh || sh.getLastRow() < 2) return out;
  var tz = ss.getSpreadsheetTimeZone();
  var now = new Date();
  var today = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  var from = Utilities.formatDate(new Date(now.getTime() - 6 * 86400000), tz, 'yyyy-MM-dd');
  var byName = {};
  readStores_().forEach(function (s) { byName[s.name] = s.code; });
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, Math.max(11, sh.getLastColumn())).getValues();
  v.forEach(function (r) {
    if (!(r[0] instanceof Date)) return;
    var day = Utilities.formatDate(r[0], tz, 'yyyy-MM-dd');
    if (day < from) return;
    var code = String(r[10] || '').trim() || byName[String(r[1]).trim()];
    if (!code) return;
    var c = out[code] || (out[code] = { today: 0, week: 0 });
    c.week++;
    if (day === today) c.today++;
  });
  return out;
}

// 初回(とApps Scriptを更新したとき)にエディタで実行:権限の承認・シート作成・APIキー確認・管理パスワード発行
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(HEADERS);
    sh.setFrozenRows(1);
    sh.getRange('D:D').setNumberFormat('@');
  } else if (!sh.getRange(1, 11).getValue()) {
    sh.getRange(1, 11).setValue('店舗コード');
  }
  masterSheet_();
  var pw = adminPassword_();
  UrlFetchApp.fetch('https://www.google.com', { muteHttpExceptions: true }); // 外部通信の権限を承認させる
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  Logger.log(key ? 'OK: GEMINI_API_KEY 設定済み' : '注意: GEMINI_API_KEY が未設定です(JANスキャンだけなら不要)');
  Logger.log('本部画面のパスワード: ' + pw + '(シート「' + ADMIN_SHEET + '」にも記載)');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
