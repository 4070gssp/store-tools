// ===== 廃棄ロス管理(ラベル読取版) Apps Script =====
// スクリプト プロパティに GEMINI_API_KEY を設定してください。
// JANスキャンの記録はGeminiを呼ばずにそのまま書き込みます(トークン消費なし)。
// (推奨)スクリプト プロパティに APP_TOKEN を設定すると、合言葉が一致する送信だけ受け付けます。
var SHEET_NAME = '廃棄記録_ラベル';
var APP_TOKEN = '4qNAzmCdYeZZ43cxUbubeSBq'; // 合言葉。ツール作成時に自動で入ります(空ならスクリプト プロパティ APP_TOKEN を使用)
var STORE_SEED = []; // 店舗マスタの初期値(ツール作成時に自動で入ります。空ならA店〜W店)
var MASTER_SHEET = '店舗マスタ';
var ADMIN_SHEET = '管理設定';
var VERSION = 5;
var HEADERS = ['日時', '店舗', '区分', 'JAN', '商品名', '税抜価格', 'グラム単価', '単価基準', '数量', '廃棄額(税抜)', '店舗コード'];
// 先頭のモデルから試し、商品名か価格が読めなければ次のモデルで読み直す(安いモデル→高精度モデル)
// ※Gemini 2.5 系は新規ユーザーには提供停止のため使わない
var GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];

var PROMPT =
  'あなたは日本のスーパーの商品ラベル(惣菜・精肉・鮮魚・青果の値札シール、棚札)を読み取る係です。' +
  '画像のラベルの印字を正確に読み、次のキーを持つJSONオブジェクトを1つだけ返してください。説明文は不要です。\n' +
  '- name: 商品名。「品名」「名称」欄、またはラベルで一番大きい商品名の文字。産地・部位・用途も商品名に含まれていれば含める(例「国産豚ロース生姜焼用」)。改行は半角スペースに。読めなければ null\n' +
  '- priceExTax: 税抜価格の数値。「本体価格」「税抜」「価格(税抜)」の金額\n' +
  '- priceInTax: 税込価格の数値。「税込」「お支払い金額」「税込価格」の金額\n' +
  '  ※金額が1つだけで税込/税抜の表記が無い場合は priceExTax に入れる\n' +
  '  ※「税込 322円」のように税込が別に小さく書かれている場合、表記の無い大きな金額(例 298)が税抜価格\n' +
  '- unitPrice: グラム単価の数値(「100g当り」「100gあたり」「100g当(円)」の欄の金額)\n' +
  '- unitBasis: unitPrice の基準量。"100g" "10g" "1g" "1kg" のいずれか\n' +
  '- weight: 内容量・正味量(g)の数値。kgならgに換算\n' +
  '- barcode: バーコードの下に印字された数字(8桁または13桁)。読めなければ null\n' +
  '- discountedPrice: 「半額」「○円引」「○%引」などの値引シールがある場合の値引後価格。計算できなければ null\n' +
  '記載が無い項目は null。価格は値引シールより下にある元の印字価格を使う。' +
  '数値はカンマ・円記号・単位を除いた半角数字のみ。消費期限・加工日・保存方法・バーコードの数字は価格と取り違えないこと。' +
  '画像にラベルが写っていない、またはピンボケで読めない場合は全項目 null。';

function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    if (data.action === 'admin') return json_(handleAdmin_(data)); // 本部画面(管理パスワードで認証)
    var token = APP_TOKEN || PropertiesService.getScriptProperties().getProperty('APP_TOKEN');
    if (token && data.token !== token) {
      return json_({ result: 'error', code: 'unauthorized', message: 'unauthorized' });
    }
    if (data.action === 'ping') {
      var hasKey = !!PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
      var ai = hasKey && data.testAi ? testGemini_() : null;
      return json_({ result: 'success', version: VERSION, sheet: SHEET_NAME, gemini: hasKey,
        aiOk: ai ? ai.ok : null, aiModel: ai && ai.model, aiError: ai && ai.error });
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
  var key = geminiKey_();
  var best = null, lastErr = null;
  for (var i = 0; i < GEMINI_MODELS.length; i++) {
    try {
      var r = callGemini_(GEMINI_MODELS[i], key, [{ text: PROMPT }, { inline_data: { mime_type: mime, data: b64 } }], true);
      if (Object.prototype.toString.call(r) === '[object Array]') r = r[0] || {};
      r._model = GEMINI_MODELS[i];
      var hasPrice = r.priceExTax !== null && r.priceExTax !== undefined || r.priceInTax !== null && r.priceInTax !== undefined;
      if (r.name && hasPrice) return r;
      if (!best || (!best.name && r.name)) best = r;
    } catch (err) {
      lastErr = err;
    }
  }
  if (best) return best;
  throw lastErr || new Error('読み取れませんでした');
}

function geminiKey_() {
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('GEMINI_API_KEY が未設定です(Apps Scriptのスクリプト プロパティに登録してください)');
  return key.trim();
}

function callGemini_(model, key, parts, asJson) {
  var gen = { temperature: 0, thinkingConfig: { thinkingLevel: 'low' } };
  if (asJson) gen.responseMimeType = 'application/json';
  var post = function () {
    return UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
      method: 'post', contentType: 'application/json',
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify({ contents: [{ parts: parts }], generationConfig: gen }),
      muteHttpExceptions: true
    });
  };
  var res = post();
  // 思考レベルの指定に未対応のモデルなら、指定を外して1回だけ再試行
  if (res.getResponseCode() === 400 && /thinking/i.test(res.getContentText())) {
    delete gen.thinkingConfig;
    res = post();
  }
  var code = res.getResponseCode();
  var body;
  try { body = JSON.parse(res.getContentText()); } catch (e) { body = null; }
  if (code !== 200) {
    var msg = body && body.error && body.error.message ? body.error.message : res.getContentText().slice(0, 200);
    throw new Error(model + ' (' + code + '): ' + msg);
  }
  var cand = body && body.candidates && body.candidates[0];
  if (!cand || !cand.content || !cand.content.parts) {
    throw new Error(model + ': 応答が空です(' + (cand && cand.finishReason || (body && body.promptFeedback && body.promptFeedback.blockReason) || 'unknown') + ')');
  }
  var text = cand.content.parts.filter(function (p) { return p.text && !p.thought; }).map(function (p) { return p.text; }).join('');
  if (!asJson) return text;
  text = text.replace(/^\s*```(json)?/i, '').replace(/```\s*$/, '').trim();
  return JSON.parse(text);
}

// 接続テスト用:APIキーとモデルが使えるかを小さな呼び出しで確認
function testGemini_() {
  var key;
  try { key = geminiKey_(); } catch (e) { return { ok: false, error: 'GEMINI_API_KEY が未設定です' }; }
  var errors = [];
  for (var i = 0; i < GEMINI_MODELS.length; i++) {
    try { callGemini_(GEMINI_MODELS[i], key, [{ text: 'OK とだけ返してください' }], false); return { ok: true, model: GEMINI_MODELS[i] }; }
    catch (e) { errors.push(String(e.message || e)); }
  }
  return { ok: false, error: errors.join(' / ').slice(0, 300) };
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
  if (key) {
    var t = testGemini_();
    Logger.log(t.ok ? 'OK: Gemini 接続確認済み(' + t.model + ')' : '注意: Gemini の呼び出しに失敗: ' + t.error);
  } else {
    Logger.log('注意: GEMINI_API_KEY が未設定です(JANスキャンだけなら不要)');
  }
  Logger.log('本部画面のパスワード: ' + pw + '(シート「' + ADMIN_SHEET + '」にも記載)');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
