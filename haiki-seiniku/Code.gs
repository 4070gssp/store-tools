// ===== 廃棄ロス管理(ラベル読取版) Apps Script =====
// スクリプト プロパティに GEMINI_API_KEY を設定してください。
// JANスキャンの記録はGeminiを呼ばずにそのまま書き込みます(トークン消費なし)。
// (推奨)スクリプト プロパティに APP_TOKEN を設定すると、合言葉が一致する送信だけ受け付けます。
var SHEET_NAME = '廃棄記録_ラベル';
var APP_TOKEN = '4qNAzmCdYeZZ43cxUbubeSBq'; // 合言葉。ツール作成時に自動で入ります(空ならスクリプト プロパティ APP_TOKEN を使用)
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
    sheet.appendRow(['日時', '店舗', '区分', 'JAN', '商品名', '税抜価格', 'グラム単価', '単価基準', '数量', '廃棄額(税抜)']);
    sheet.setFrozenRows(1);
    sheet.getRange('D:D').setNumberFormat('@'); // JANの先頭0や桁落ちを防ぐ
  }
  var blank = function (v) { return v === null || v === undefined ? '' : v; };
  var hasUnit = d.unitPrice !== null && d.unitPrice !== undefined && d.unitPrice !== '';
  sheet.appendRow([
    new Date(d.timestamp), d.store, d.type || 'ラベル', blank(d.jan) === '' ? '' : String(d.jan),
    blank(d.name), blank(d.priceExTax),
    hasUnit ? d.unitPrice : '', hasUnit ? d.unitBasis : '',
    d.quantity, blank(d.amount)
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

// ブラウザで /exec を開くと動作確認できる
function doGet() {
  return json_({ result: 'success', message: 'running', sheet: SHEET_NAME });
}

// 初回だけエディタで実行:権限の承認・シート作成・APIキー確認をまとめて行う
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(SHEET_NAME)) {
    var sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(['日時', '店舗', '区分', 'JAN', '商品名', '税抜価格', 'グラム単価', '単価基準', '数量', '廃棄額(税抜)']);
    sh.setFrozenRows(1);
    sh.getRange('D:D').setNumberFormat('@');
  }
  UrlFetchApp.fetch('https://www.google.com', { muteHttpExceptions: true }); // 外部通信の権限を承認させる
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  Logger.log(key ? 'OK: GEMINI_API_KEY 設定済み' : '注意: GEMINI_API_KEY が未設定です(JANスキャンだけなら不要)');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
