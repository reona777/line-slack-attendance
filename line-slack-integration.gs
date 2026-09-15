// LINE × Slack 統合スクリプト
// 生徒・保護者・公式LINEとSlackを双方向に連携し、入退室管理・遅刻通知を自動化する。
//
// 設定値はすべてスクリプトプロパティから読む。チャンネルID・トークン・シート名を
// コードに書かない（組織ごとに違う値をリポジトリに残さないため）。

// スクリプトプロパティは getProperties() で一度にまとめて読む。getProperty() は1回ごとに
// 往復通信が発生し、この定数ブロックは doPost が呼ばれるたび（捨てるだけの再送でも）
// 毎回評価されるので、往復回数がそのまま応答時間に乗る。
const PROPS = PropertiesService.getScriptProperties().getProperties();

// LINE Channel Access Tokens
const LINE_ACCESS_TOKEN_STUDENT  = PROPS.LINE_ACCESS_TOKEN_STUDENT;
const LINE_ACCESS_TOKEN_PARENT   = PROPS.LINE_ACCESS_TOKEN_PARENT;
const LINE_ACCESS_TOKEN_OFFICIAL = PROPS.LINE_ACCESS_TOKEN_OFFICIAL;

// Slack
const SLACK_BOT_TOKEN = PROPS.SLACK_BOT_TOKEN;
const BOT_USER_ID         = PROPS.BOT_USER_ID;
const PARENT_BOT_USER_ID  = PROPS.PARENT_BOT_USER_ID;
const OFFICIAL_BOT_USER_ID = PROPS.OFFICIAL_BOT_USER_ID;
const PARENT_CHANNEL_ID        = PROPS.PARENT_CHANNEL_ID;
const OFFICIAL_LINE_CHANNEL_ID = PROPS.OFFICIAL_LINE_CHANNEL_ID;
const LATE_NOTIFY_CHANNEL_ID   = PROPS.LATE_NOTIFY_CHANNEL_ID;
const ERROR_NOTIFY_CHANNEL_ID  = PROPS.ERROR_NOTIFY_CHANNEL_ID;

// 削除済みの旧ボットのユーザーID（カンマ区切り・任意）。
// 表示名が現行ボットと同じだと、メンション候補や過去メッセージのコピペで
// 旧ボット宛のメンションが作られることがあるため、これも転送コマンドとして受け付ける。
const SLACK_LEGACY_BOT_USER_IDS = String(PROPS.LEGACY_BOT_USER_IDS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

// Spreadsheet / Drive
const SPREADSHEET_ID  = PROPS.SPREADSHEET_ID;
const DRIVE_FOLDER_ID = PROPS.DRIVE_FOLDER_ID;

// Sheet names
const SHEET_NAME      = PROPS.ATTENDANCE_SHEET_NAME || '出席管理';
const LINE_SHEET_NAME = PROPS.LINE_SHEET_NAME        || 'line';

// Defaults
const DEFAULT_CHANNEL = PROPS.DEFAULT_CHANNEL || 'line-general';
const SCHOOL_NAME     = PROPS.SCHOOL_NAME     || '自習室';

// Webアプリを守る合言葉。未設定なら認証なしで動く（開発用）
const ROSTER_TOKEN = PROPS.ROSTER_TOKEN;

// 一括LINE送信の結果を控えておくプロパティ。POSTの応答はGoogleのウェブアプリ層を経由するので、
// こちらが返しても呼び出し側に届かないことがある（29件・53秒の実行で、応答が /exec へのGETに
// 化けて doGet の unauthorized が返った）。送信はできているのに送信元は結果が分からず、
// 毎回「確認できませんでした」を通知する羽目になる。
// ここに残しておけば doGet の action=lessonSendResult で後から拾える。
const LESSON_SEND_RESULT_KEY = 'LESSON_LAST_SEND_RESULT';

// 転送でDriveに残したファイルを保持する日数
const FORWARD_FILE_RETENTION_DAYS = Number(PROPS.FORWARD_FILE_RETENTION_DAYS || 90);

// Gmail subject patterns for check-in / check-out detection
const CHECKIN_SUBJECT_SUFFIX  = PROPS.CHECKIN_SUBJECT_SUFFIX  || '登校お知らせ';
const CHECKOUT_SUBJECT_SUFFIX = PROPS.CHECKOUT_SUBJECT_SUFFIX || '下校お知らせ';

const COL = {
  DAY_OF_WEEK          : 0,
  NAME                 : 1,
  PROMISE_IN           : 2,
  CHECKIN              : 3,
  PROMISE_OUT          : 4,
  CHECKOUT             : 5,
  ABSENT               : 6,
  PARENT_CHECKIN_NOTIF : 7,
  STUDENT_LATE_NOTIF   : 8,
  STUDENT_OUT_NOTIF    : 9,
  PARENT_LATE_NOTIF    : 10,
  PARENT_OUT_NOTIF     : 11,
  STUDENT_LINE_ID      : 12,
  PARENT_LINE_ID       : 13,
};

// ─── エラーハンドリング ──────────────────────────────────────────────

function makeErrorResponse(errorMessage) {
  return {
    getResponseCode: function() { return 0; },
    getContentText: function() { return JSON.stringify({ ok: false, error: errorMessage || 'exception' }); }
  };
}

function notifyApiError(service, action, target, response, extra) {
  try {
    let code = response ? response.getResponseCode() : '';
    let body = response ? response.getContentText() : '';

    const text =
      `⚠️ API送信失敗\n` +
      `サービス：${service}\n` +
      `処理：${action}\n` +
      `対象：${target || '不明'}\n` +
      `HTTP：${code || '不明'}\n` +
      `詳細：${body || extra || 'なし'}`;

    Logger.log(text);

    UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
      method: 'post',
      contentType: 'application/json; charset=utf-8',
      headers: { 'Authorization': 'Bearer ' + SLACK_BOT_TOKEN },
      payload: JSON.stringify({ channel: ERROR_NOTIFY_CHANNEL_ID, text: text }),
      muteHttpExceptions: true
    });
  } catch (err) {
    Logger.log('notifyApiError自体が失敗: ' + err);
  }
}

/**
 * 転送処理が例外で落ちたときに知らせる。投稿先は notifyApiError と同じエラー通知チャンネル。
 * 前段に中継を置いてLINEへ200を返すようにした結果、「失敗すればLINEが再送してくれる」という
 * 偶然の保険が外れた。ここで黙って落とすと「LINEには来ているのにSlackに出ない」が無通知で
 * 起きる（イベントIDはclaim済みなので、仮に再送が来ても捨てられる）。
 */
function notifyForwardCrash_(action, target, err) {
  notifyApiError('転送', action, target, null,
    String(err) + '\nこのメッセージは転送されていません。LINEを直接確認してください。');
}

/**
 * 安全網の疎通確認。エディタから手動でだけ実行する（トリガーには登録しない）。
 * 失敗通知は滅多に鳴らないので、鳴っていないのか壊れているのか区別がつかなくなる。
 * これを実行して通知チャンネルに届けば、通知経路は生きている。
 */
function testForwardCrashNotify() {
  notifyForwardCrash_('疎通確認（実際の失敗ではありません）', '手動実行',
    new Error('これはテストです。転送は行われていません。'));
}

// ─── Slack / LINE 送信ヘルパー ───────────────────────────────────────

function safeSlackPost(channel, text, action) {
  try {
    const res = UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
      method: 'post',
      contentType: 'application/json; charset=utf-8',
      headers: { 'Authorization': 'Bearer ' + SLACK_BOT_TOKEN },
      payload: JSON.stringify({ channel: channel, text: text }),
      muteHttpExceptions: true
    });

    let body = {};
    try { body = JSON.parse(res.getContentText() || '{}'); }
    catch (e) { body = { ok: false, error: 'json_parse_error: ' + e }; }

    if (res.getResponseCode() !== 200 || !body.ok) {
      notifyApiError('Slack', action || 'chat.postMessage', channel, res);
    }
    return res;
  } catch (err) {
    notifyApiError('Slack', action || 'chat.postMessage', channel, null, String(err));
    return makeErrorResponse(String(err));
  }
}

function safeLinePush(to, msg, token, action, silent = false) {
  try {
    if (!to || String(to).length < 10) {
      if (!silent) notifyApiError('LINE', action || 'push message', to, null, 'LINE IDが空または不正です');
      return makeErrorResponse('invalid_line_user_id');
    }

    const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
      method: 'post',
      contentType: 'application/json; charset=utf-8',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      payload: JSON.stringify({ to: to, messages: [{ type: 'text', text: msg }] }),
      muteHttpExceptions: true
    });

    if (res.getResponseCode() !== 200) {
      if (!silent) notifyApiError('LINE', action || 'push message', to, res);
    }
    return res;
  } catch (err) {
    if (!silent) notifyApiError('LINE', action || 'push message', to, null, String(err));
    return makeErrorResponse(String(err));
  }
}

function safeLinePushImage(to, imageUrl, token, action, silent = false) {
  try {
    if (!to || String(to).length < 10) {
      if (!silent) notifyApiError('LINE', action || 'push image', to, null, 'LINE IDが空または不正です');
      return makeErrorResponse('invalid_line_user_id');
    }

    const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
      method: 'post',
      contentType: 'application/json; charset=utf-8',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      payload: JSON.stringify({ to: to, messages: [{ type: 'image', originalContentUrl: imageUrl, previewImageUrl: imageUrl }] }),
      muteHttpExceptions: true
    });

    if (res.getResponseCode() !== 200) {
      if (!silent) notifyApiError('LINE', action || 'push image', to, res);
    }
    return res;
  } catch (err) {
    if (!silent) notifyApiError('LINE', action || 'push image', to, null, String(err));
    return makeErrorResponse(String(err));
  }
}

/**
 * LINE送信して、成功したときだけ true を返す。
 *
 * 「通知済」フラグは送信できたときだけ立てたい。送信に失敗したのにフラグを立てると
 * 次のトリガーで再送されず、そのまま届かずに終わる。呼び出し側はこの戻り値で
 * フラグを立てるかどうかを決める。
 * 失敗を伝えるSlack通知は、同じ対象について1日1回に抑える（5分おきのトリガーで
 * 鳴り続けるのを防ぐ）。
 */
function sendLineChecked(to, msg, token, name, action) {
  const res = safeLinePush(to, msg, token, action, true);
  try {
    const code = res.getResponseCode();
    const body = JSON.parse(res.getContentText() || '{}');
    if (code === 200 && body.ok !== false) return true;

    const today   = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
    const propKey = `fail_notif_${name}_${action}_${today}`;
    const props   = PropertiesService.getScriptProperties();
    if (!props.getProperty(propKey)) {
      safeSlackPost(
        ERROR_NOTIFY_CHANNEL_ID,
        `📵 LINE送信に失敗したため「通知済」をセットしませんでした（次回トリガーで再送します）\n` +
        `対象：${name}（${action}）\nHTTP：${code}\n詳細：${res.getContentText()}`,
        'LINE送信失敗→通知済セット抑止'
      );
      props.setProperty(propKey, '1');
    }
    return false;
  } catch (e) {
    return false;
  }
}

function sendLineWithToken(to, msg, token) {
  return safeLinePush(to, msg, token, 'sendLineWithToken');
}

// ─── スプレッドシート管理 ────────────────────────────────────────────

function normalizeLineName_(value) {
  return String(value || "").normalize("NFKC").replace(/[ 　]/g, "").trim();
}

function buildParentLineMap_(lineValues) {
  const parentMap = {};
  for (let i = 1; i < lineValues.length; i++) {
    const parentUid       = String(lineValues[i][4] || "").trim();  // E列：保護者UID
    const parentStudentName = String(lineValues[i][6] || "").trim(); // G列：対応生徒名
    if (!parentUid || !parentStudentName) continue;
    parentMap[normalizeLineName_(parentStudentName)] = parentUid;
  }
  return parentMap;
}

/**
 * 保護者UIDの集合を作る。
 * 一括送信では宛先ごとに保護者かどうかを判定する必要があるが、
 * 都度シートを読むと人数分の読み取りが発生する。シートは1回だけ読む。
 */
function buildParentUidSet_() {
  const lineValues = SpreadsheetApp.openById(SPREADSHEET_ID)
    .getSheetByName(LINE_SHEET_NAME).getDataRange().getValues();
  const set = {};
  for (let i = 1; i < lineValues.length; i++) {
    const parentUid = String(lineValues[i][4] || "").trim();
    if (parentUid) set[parentUid] = true;
  }
  return set;
}

function syncStudentLineIds() {
  const ss        = SpreadsheetApp.getActiveSpreadsheet();
  const master    = ss.getSheetByName(SHEET_NAME);
  const lineSheet = ss.getSheetByName(LINE_SHEET_NAME);
  const mData     = master.getDataRange().getValues();
  const lData     = lineSheet.getDataRange().getValues();

  const studentIdMap = {};
  lData.forEach(r => { if (r[2] && r[0]) studentIdMap[String(r[2]).replace(/\s/g, '')] = String(r[0]); });
  const parentIdMap = {};
  lData.forEach(r => { if (r[6] && r[4]) parentIdMap[String(r[6]).replace(/\s/g, '')] = String(r[4]); });

  for (let i = 1; i < mData.length; i++) {
    const name = String(mData[i][COL.NAME]).replace(/\s/g, '');
    if (!name) {
      master.getRange(i + 1, COL.STUDENT_LINE_ID + 1).clearContent();
      master.getRange(i + 1, COL.PARENT_LINE_ID + 1).clearContent();
    } else {
      if (studentIdMap[name]) master.getRange(i + 1, COL.STUDENT_LINE_ID + 1).setValue(studentIdMap[name]);
      if (parentIdMap[name])  master.getRange(i + 1, COL.PARENT_LINE_ID + 1).setValue(parentIdMap[name]);
    }
  }
}

// ─── イベントの重複排除 ──────────────────────────────────────────────

const EVENT_CLAIM_TTL_SEC  = 21600;              // 6時間。Slackの再送ウィンドウより十分長い
const EVENT_CLAIM_PROP_KEY = "CLAIMED_EVENT_IDS";
const EVENT_CLAIM_KEEP     = 200;                // 永続側で覚えておく処理済みイベントの件数

/**
 * このイベントを「自分が処理する」と宣言する。
 * 戻り値は 'claimed'（処理してよい）／'duplicate'（処理済み）／'locked'（判定できなかった）。
 *
 * Slackは3秒以内に応答が返らないと同じ event_id で再送してくる。
 * 「処理済みか確認する」と「処理済みとして記録する」の間に隙間があると、
 * その再送が割り込んで同じ投稿を2回転送してしまう。そこでスクリプトロックで原子的にする。
 *
 * **ロックの中でスプレッドシートを触らない。** 判定にシートの読み書きを入れていた頃は
 * ロックを分単位で握ってしまい、その間に届いた再送がロック待ちで落ちて逆に不達になった。
 * 判定はCacheServiceだけで行い、ロックの保持をミリ秒に抑える。
 * シートへの記録は監査用なので recordEventId_ でロックの外・転送のあとに回す。
 *
 * **ところが CacheService は6時間を指定しても1分ほどで消えることがある。**
 * 同一イベントの再送が62秒間隔で16回、全部「新規」として通り、同じ本文が16回転送された。
 * 消えても例外は出ないので、コードもログも正常に見えたまま壊れる。
 * 再送は例外ではなく常態という前提に立ち、キャッシュが消えていても止まるよう
 * PropertiesService の処理済みリストを第二関門に置く。
 * ロックの中で触ってよいのはここまで（シートI/Oは分単位になるので入れない）。
 */
function claimEventId_(eventId) {
  const cache = CacheService.getScriptCache();
  const key   = "claim_" + eventId;
  const lock  = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
  } catch (err) {
    // キャッシュを見るだけなので、ここに来るのは異常。黙って捨てると
    // 「送ったのに何も起きない」になるため、呼び出し側から知らせる。
    Logger.log("イベントIDのロック取得に失敗: " + eventId + " / " + err);
    return "locked";
  }
  try {
    if (cache.get(key)) return "duplicate";
    if (isClaimedInProps_(eventId)) {
      cache.put(key, "1", EVENT_CLAIM_TTL_SEC);   // 消えていたキャッシュを温め直す
      return "duplicate";
    }
    rememberClaimInProps_(eventId);
    cache.put(key, "1", EVENT_CLAIM_TTL_SEC);
    return "claimed";
  } finally {
    lock.releaseLock();
  }
}

/**
 * 処理済みイベントIDの永続リスト。キャッシュが消えても二重送信を止めるための第二関門。
 * **読み書きに失敗しても転送は止めない**（キャッシュ判定だけで続行する）。
 * ここで転送を止めると、プロパティが一時的に読めないだけで不達になってしまう。
 */
function readClaimedIds_() {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(EVENT_CLAIM_PROP_KEY);
    const ids = JSON.parse(raw || "[]");
    return Array.isArray(ids) ? ids : [];
  } catch (err) {
    Logger.log("処理済みイベントIDの読み取りに失敗（キャッシュ判定だけで続行）: " + err);
    return [];
  }
}

function isClaimedInProps_(eventId) {
  return readClaimedIds_().indexOf(eventId) >= 0;
}

function rememberClaimInProps_(eventId) {
  try {
    let ids = readClaimedIds_();
    ids.push(eventId);
    if (ids.length > EVENT_CLAIM_KEEP) ids = ids.slice(ids.length - EVENT_CLAIM_KEEP);
    // 1プロパティ9KBの上限に当てないよう、長いIDが続いたときは古い方から捨てる
    while (ids.length > 1 && JSON.stringify(ids).length > 8000) ids = ids.slice(1);
    PropertiesService.getScriptProperties().setProperty(EVENT_CLAIM_PROP_KEY, JSON.stringify(ids));
  } catch (err) {
    Logger.log("処理済みイベントIDの記録に失敗（転送は続行）: " + err);
  }
}

/**
 * 処理済みイベントの監査ログ。二重転送を調べるときの起点になるので残すが、
 * 転送の可否はここに依存させない（シートが遅くても落ちても転送を止めない）。
 */
function recordEventId_(spreadsheetId, eventId) {
  try {
    saveEventId(spreadsheetId, eventId);
  } catch (err) {
    Logger.log("イベントIDのシート記録に失敗（転送は実施済み）: " + eventId + " / " + err);
  }
}

function saveEventId(spreadsheetId, eventId) {
  const ss = SpreadsheetApp.openById(spreadsheetId);
  let sheet = ss.getSheetByName("イベントID");
  if (!sheet) sheet = ss.insertSheet("イベントID");
  sheet.appendRow([eventId, new Date()]);
  const lastRow = sheet.getLastRow();
  // 常に直近500件は残す。一度に全部消すと、削除直後に届いた再送を弾けなくなる。
  if (lastRow > 600) sheet.deleteRows(1, lastRow - 500);
}

function upsertOfficialLineUser_(userId, displayName) {
  const ss     = SpreadsheetApp.openById(SPREADSHEET_ID);
  const sheet  = ss.getSheetByName(LINE_SHEET_NAME);
  const values = sheet.getDataRange().getValues();
  const uid    = String(userId || '').trim();
  const name   = String(displayName || '').trim();
  if (!uid) return;

  const COL_UID  = 9;
  const COL_NAME = 10;

  for (let i = 1; i < values.length; i++) {
    if (String(values[i][COL_UID - 1] || '').trim() === uid) {
      sheet.getRange(i + 1, COL_NAME).setValue(name || values[i][COL_NAME - 1]);
      return;
    }
  }

  let targetRow = -1;
  for (let i = 1; i < values.length; i++) {
    if (!String(values[i][COL_UID - 1] || '').trim() && !String(values[i][COL_NAME - 1] || '').trim()) {
      targetRow = i + 1;
      break;
    }
  }
  if (targetRow < 0) targetRow = sheet.getLastRow() + 1;
  sheet.getRange(targetRow, COL_UID).setValue(uid);
  sheet.getRange(targetRow, COL_NAME).setValue(name);
}

// ─── GAS Webアプリ エンドポイント ────────────────────────────────────

/**
 * 合言葉が設定されていれば、一致する呼び出しにだけ応じる。
 * GASのWebアプリURLは知っていれば誰でも叩けるので、名簿の取得と一括送信は保護する。
 */
function isAuthorizedRosterRequest_(given) {
  if (!ROSTER_TOKEN) return true;
  return String(given || "") === ROSTER_TOKEN;
}

/**
 * 一括送信の結果を控える。requestId を送ってこない呼び出し（送信ページなど）では何もしない。
 * **保存に失敗しても例外を外に出さない。** ここで転ぶとLINEを送り終えた応答まで巻き添えになる。
 */
function saveBulkSendResult_(requestId, results) {
  if (!requestId) return;
  try {
    const pack = list => JSON.stringify({
      requestId: String(requestId),
      savedAt: new Date().toISOString(),
      results: list,
    });
    let slim = results.map(r => {
      const item = { name: r.name, status: r.status };
      if (r.recipient) item.recipient = r.recipient;
      if (r.code !== undefined && r.code !== null) item.code = r.code;
      if (r.error) item.error = String(r.error).slice(0, 120);
      return item;
    });
    // 1プロパティ9KBの上限。溢れそうなときは理由の文言から捨てる（分類に要るのは status と code）。
    if (pack(slim).length > 8000) slim = slim.map(r => { delete r.error; return r; });
    PropertiesService.getScriptProperties().setProperty(LESSON_SEND_RESULT_KEY, pack(slim));
  } catch (err) {
    Logger.log('一括送信結果の控えを保存できませんでした（送信自体は完了しています）: ' + err);
  }
}

/**
 * 通知チャンネルへ投げる。**戻りの ok まで見る。**
 * notifyApiError は muteHttpExceptions のまま応答を捨てているので、投稿に失敗しても
 * 何も残らず「通知が出ていない＝正常」の根拠に使えない。ここは同じ轍を踏まない。
 * 投稿できたかを返す。失敗しても例外は投げない（呼び出し元を巻き込まない）。
 */
function postToErrorChannel_(text) {
  try {
    const res = UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
      method: 'post',
      contentType: 'application/json; charset=utf-8',
      headers: { 'Authorization': 'Bearer ' + SLACK_BOT_TOKEN },
      payload: JSON.stringify({ channel: ERROR_NOTIFY_CHANNEL_ID, text: text }),
      muteHttpExceptions: true
    });
    const code = res.getResponseCode();
    const body = JSON.parse(res.getContentText() || '{}');
    if (code !== 200 || body.ok !== true) {
      Logger.log('通知チャンネルへの投稿に失敗: HTTP ' + code + ' / ' + res.getContentText());
      return false;
    }
    return true;
  } catch (err) {
    Logger.log('通知チャンネルへの投稿で例外: ' + err);
    return false;
  }
}

/**
 * 授業リマインドが今日ここへ届いたかを見張る。13時台の日次トリガーから呼ぶ。
 *
 * 送信側（GitHub Actions）はランナーごと消えることがあり、そうなると**ワークフローの
 * 中からは何も通知できない**。打ち切りと手動キャンセルは送信側で拾えるようにしたが、
 * ランナー消失とハングでは通知ステップ自体が動かない。受け取る側から見るのが確実。
 *
 * 判定は一括送信の控えの savedAt。対象が0件の日も送信側が空のPOSTを1本投げてくるので、
 * 「授業が無い日」と「止まった日」を取り違えない。
 */
function checkLessonReminderArrived() {
  const today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
  let savedDay = '';
  try {
    const parsed = JSON.parse(PropertiesService.getScriptProperties().getProperty(LESSON_SEND_RESULT_KEY) || 'null');
    if (parsed && parsed.savedAt) {
      savedDay = Utilities.formatDate(new Date(parsed.savedAt), 'Asia/Tokyo', 'yyyy-MM-dd');
    }
  } catch (err) {
    Logger.log('授業リマインドの控えを読めませんでした: ' + err);
  }
  if (savedDay === today) return;
  postToErrorChannel_(
    '🚨 授業リマインドが今日まだ届いていません\n' +
    '本番も予備の再実行もGASに到達していません。' +
    '明日の授業のLINEが生徒へ送られていない可能性が高いです。\n' +
    'リマインド側のGitHub Actionsの実行を確認してください。\n' +
    '最後に受け取った日：' + (savedDay || '記録なし')
  );
}

/**
 * 上の見張りを毎日13時台に動かす。エディタから1回実行すれば足りる。
 * **送信時刻と同じ時間帯には置けない。** GASの時間主導トリガーは分を指定できず、
 * atHour(12) は12:05〜12:35に振れるので、12:07の本番より先に動いて毎日誤検知する。
 * 12:17の予備より確実に後ろになる13時台に置く。
 */
function installLessonWatchTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'checkLessonReminderArrived')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkLessonReminderArrived').timeBased().atHour(13).everyDays(1).create();
  Logger.log('授業リマインドの到着監視トリガーを13時台に設定しました');
}

function doGet(e) {
  const callback = e && e.parameter ? e.parameter.callback : "";

  if (!isAuthorizedRosterRequest_(e && e.parameter ? e.parameter.token : "")) {
    const denied = JSON.stringify({ error: "unauthorized" });
    return ContentService.createTextOutput(callback ? callback + '(' + denied + ')' : denied)
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }

  // 一括送信の結果の引き取り口。POSTの応答を受け取れなかった送信元がここへ取りに来る。
  // **シートを一切読まずに返す。** ここが重いと、取りこぼしの原因と同じ詰まり方をする。
  if (e && e.parameter && e.parameter.action === 'lessonSendResult') {
    const wanted = String(e.parameter.requestId || "");
    let saved = null;
    if (wanted) {
      try {
        const parsed = JSON.parse(PropertiesService.getScriptProperties().getProperty(LESSON_SEND_RESULT_KEY) || 'null');
        if (parsed && String(parsed.requestId) === wanted) saved = parsed;
      } catch (err) {
        Logger.log('一括送信結果の控えを読めませんでした: ' + err);
      }
    }
    const json = JSON.stringify(saved || { requestId: null, results: null });
    return ContentService.createTextOutput(callback ? callback + '(' + json + ')' : json)
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }

  const ss         = SpreadsheetApp.openById(SPREADSHEET_ID);
  const lineSheet  = ss.getSheetByName(LINE_SHEET_NAME);
  const lineValues = lineSheet.getDataRange().getValues();
  const parentMap  = buildParentLineMap_(lineValues);

  const students = [];
  for (let i = 1; i < lineValues.length; i++) {
    const studentUid  = String(lineValues[i][0] || "").trim();
    const studentName = String(lineValues[i][2] || "").trim();
    if (studentUid && studentName) {
      students.push({ id: studentUid, name: studentName, parentId: parentMap[normalizeLineName_(studentName)] || "" });
    }
  }

  const parents = [];
  for (let i = 1; i < lineValues.length; i++) {
    const parentUid         = String(lineValues[i][4] || "").trim();
    const parentStudentName = String(lineValues[i][6] || "").trim();
    if (parentUid && parentStudentName) parents.push({ id: parentUid, name: parentStudentName });
  }

  const slackSheet = ss.getSheetByName("slack ID");
  const slackMap   = {};
  if (slackSheet) {
    slackSheet.getDataRange().getValues().forEach(r => {
      if (r[0] && r[1]) slackMap[r[0].toString().trim()] = r[1].toString().trim();
    });
  }

  const json   = JSON.stringify({ students, parents, slackIds: slackMap });
  const output = callback ? callback + '(' + json + ')' : json;
  return ContentService.createTextOutput(output).setMimeType(ContentService.MimeType.JAVASCRIPT);
}

function doPost(e) {
  let data;
  try {
    data = JSON.parse(e.postData.contents);
  } catch (err) {
    // 解釈できない本文は再送されても直らない。捨てる前に必ず知らせる。
    notifyForwardCrash_('doPost 本文の解釈', '不明', err);
    return ContentService.createTextOutput("OK");
  }

  // 死活監視のカナリア。シートも名簿も触らずに最短で返す（health-check.gs を参照）
  if (data.canary) {
    recordCanary_(data.canary);
    return ContentService.createTextOutput("OK");
  }

  // LINE一括送信
  if (data.students) {
    if (!isAuthorizedRosterRequest_(data.token)) {
      return ContentService.createTextOutput(JSON.stringify({ error: "unauthorized" }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const parentUids = buildParentUidSet_();   // シートは1回だけ読む
    const results = data.students.map(s => {
      try {
        const lineUserId = String(s.lineUserId || "").trim();
        const isParent   = parentUids[lineUserId] === true;
        const token      = isParent ? LINE_ACCESS_TOKEN_PARENT : LINE_ACCESS_TOKEN_STUDENT;
        const action     = isParent ? `保護者LINE送信: ${s.name}` : `生徒LINE送信: ${s.name}`;
        const res        = s.imageUrl
          ? safeLinePushImage(lineUserId, s.imageUrl, token, action)
          : safeLinePush(lineUserId, s.message, token, action);
        const code       = res.getResponseCode();

        if (code === 200) return { name: s.name, status: 'sent', recipient: isParent ? 'parent' : 'student' };

        const body    = JSON.parse(res.getContentText());
        const rawMsg  = body.message || body.error || '不明なエラー';
        const detail  = body.details?.[0]?.message || '';
        const statusMap = {
          400: 'リクエスト不正（UID無効・トークン期限切れ等）',
          401: '認証失敗（Channel Access Tokenを確認）',
          403: 'ブロックまたは権限なし',
          429: 'レート制限超過（送信過多）',
          500: 'LINE APIサーバーエラー',
        };
        const msgPatterns = [
          { pattern: /not agreed/i,       label: 'LINE連携未同意' },
          { pattern: /reply token/i,      label: 'リプライトークンが無効' },
          { pattern: /user.*not.*valid/i, label: 'UID形式が不正' },
          { pattern: /blocked/i,          label: 'ユーザーにブロックされています' },
          { pattern: /not found/i,        label: 'ユーザーが見つかりません' },
        ];
        const matched     = msgPatterns.find(({ pattern }) => pattern.test(rawMsg) || pattern.test(detail));
        const friendlyMsg = matched?.label || statusMap[code] || `エラー(${code}): ${rawMsg}`;
        Logger.log(`LINE送信失敗 [${s.name} / ${isParent ? '保護者' : '生徒'}]: ${code} / ${rawMsg}${detail ? ' / ' + detail : ''}`);
        return { name: s.name, status: 'failed', recipient: isParent ? 'parent' : 'student', error: friendlyMsg, code };
      } catch (err) {
        notifyApiError('LINE', `LINE送信: ${s.name}`, s.lineUserId, null, String(err));
        return { name: s.name, status: 'failed', error: String(err) };
      }
    });
    // 応答が届かなかったときのために控える。返す前に置くので、応答が化けても結果は残る。
    saveBulkSendResult_(data.requestId, results);
    return ContentService.createTextOutput(JSON.stringify({ results })).setMimeType(ContentService.MimeType.JSON);
  }

  // Slack Event API の疎通確認
  if (data.type === "url_verification") {
    return ContentService.createTextOutput(JSON.stringify({ challenge: data.challenge })).setMimeType(ContentService.MimeType.JSON);
  }

  // Slackからのメッセージ（Slack→LINE転送）
  if (data.event && data.event.type === "message" && !data.event.bot_id) {
    const subtype = data.event.subtype || "";
    if (subtype !== "" && subtype !== "file_share" && subtype !== "message_changed") {
      return ContentService.createTextOutput("OK");
    }

    const eventId = data.event_id || data.event.ts;
    const claim   = claimEventId_(eventId);
    if (claim !== "claimed") {
      // 重複は黙って捨てる（再送のたびに鳴ってしまう）。判定できなかったときだけ知らせる。
      // lockedはキャッシュ未記録なのでSlackの自動再送（1分後・5分後）が成功しうる。
      // すぐの再投稿を促すと二重になるため、待ってから、と案内する。
      if (claim === "locked" && subtype !== "message_changed" &&
          findMentionedBotId_(data.event.text || "")) {
        notifyForwardFailure_(data.event.channel,
          "処理が混み合っていて転送できませんでした。Slackが自動で再送することがあります。\n" +
          "数分待ってもLINEに届いていない場合は、もう一度投稿してください。");
      }
      return ContentService.createTextOutput("OK");
    }

    try {
      if (subtype === "message_changed") {
        notifyEditedNotForwarded_(data.event);
        return ContentService.createTextOutput("OK");
      }

      const text       = data.event.text || "";
      const forwardCmd = parseSlackForwardCommand_(text);
      if (forwardCmd) {
        handleSlackToLine(data.event, forwardCmd);
      } else if (findMentionedBotId_(text)) {
        // メンションはされているのに宛先語が読めない＝黙って落ちるので知らせる
        notifyForwardFailure_(data.event.channel,
          "宛先の指定が読み取れませんでした。\n" +
          "メンションの直後に「転送」「保護者」「全員」のいずれかを、空白で区切って書いてください。");
      }
      return ContentService.createTextOutput("OK");
    } catch (err) {
      // 黙って落とすと、依頼した本人はLINEに届いたつもりのまま気づけない。
      notifyForwardCrash_('Slack→LINE転送', data.event.channel, err);
      return ContentService.createTextOutput("OK");
    } finally {
      // 監査用。「記録あり＝claim済み」の意味を保つため、本処理が例外で落ちても残す
      recordEventId_(SPREADSHEET_ID, eventId);
    }
  }

  // LINEからのWebhook（生徒・保護者・公式）
  if (data.events) {
    const isParentWebhook   = (data.destination === PARENT_BOT_USER_ID);
    const isOfficialWebhook = (data.destination === OFFICIAL_BOT_USER_ID);
    // 名簿は実際に転送するときだけ開く。捨てるだけの再送でシートを読むと応答が数秒かかり、
    // LINEに「失敗」と判定されて再送が止まらなくなる。
    let sheet  = null;
    let values = null;

    data.events.forEach(event => {
      if (event.type === "message" && ["text", "image", "file", "sticker"].includes(event.message.type)) {
        // LINE側が同じイベントを再送してきても二重に処理しない
        const lineEventId = event.webhookEventId || (event.message ? event.message.id : "");
        const lineClaimId = lineEventId ? "line_" + lineEventId : "";
        if (lineClaimId && claimEventId_(lineClaimId) !== "claimed") return;

        try {
          const userId  = event.source.userId;
          const message = event.message.text || "";
          if      (isOfficialWebhook) handleOfficialLine(userId, message, event);
          else if (isParentWebhook)   handleParentLine(userId, message, sheet, values, event);
          else                        handleStudentLine(userId, message, sheet, values, event);
        } finally {
          if (lineClaimId) recordEventId_(SPREADSHEET_ID, lineClaimId);
        }
      }
    });
  }

  return ContentService.createTextOutput("OK");
}

// ─── LINE Webhook ハンドラ ───────────────────────────────────────────

function handleOfficialLine(userId, message, event) {
  const profile = UrlFetchApp.fetch("https://api.line.me/v2/bot/profile/" + userId, {
    headers: { "Authorization": "Bearer " + LINE_ACCESS_TOKEN_OFFICIAL }, muteHttpExceptions: true
  });
  if (profile.getResponseCode() !== 200) { notifyApiError('LINE', '公式LINEプロフィール取得', userId, profile); return; }
  const lineName = JSON.parse(profile.getContentText()).displayName;
  upsertOfficialLineUser_(userId, lineName);

  const channel = OFFICIAL_LINE_CHANNEL_ID;
  if (event.message.type === 'text')    safeSlackPost(channel, `<!channel>\n名前：${lineName}\n内容：${message}`, "公式LINEからSlack転送");
  if (event.message.type === 'image')   transferLineImageToSlack(event.message.id, channel, lineName, LINE_ACCESS_TOKEN_OFFICIAL);
  if (event.message.type === 'file')    transferLineFileToSlack(event.message.id, event.message.fileName || 'file', channel, lineName, LINE_ACCESS_TOKEN_OFFICIAL);
  if (event.message.type === 'sticker') safeSlackPost(channel, `<!channel>\n名前：${lineName}\n内容：【スタンプ】`, "公式LINEスタンプからSlack転送");
}

function handleStudentLine(userId, message, sheet, values, event) {
  const profile = UrlFetchApp.fetch("https://api.line.me/v2/bot/profile/" + userId, {
    headers: { "Authorization": "Bearer " + LINE_ACCESS_TOKEN_STUDENT }, muteHttpExceptions: true
  });
  if (profile.getResponseCode() !== 200) { notifyApiError('LINE', '生徒LINEプロフィール取得', userId, profile); return; }
  const lineName = JSON.parse(profile.getContentText()).displayName;

  let finalName     = lineName;
  let targetChannel = DEFAULT_CHANNEL;
  let found         = false;

  for (let i = 1; i < values.length; i++) {
    if (values[i][0] === userId) {
      sheet.getRange(i + 1, 2).setValue(lineName);
      if (values[i][2]) { finalName = values[i][2]; targetChannel = values[i][2]; }
      found = true;
      break;
    }
  }
  if (!found) sheet.appendRow([userId, lineName]);

  if (event.message.type === 'text') {
    // 1回目は channel_not_found が想定内なので、エラー通知を出さずに直接叩く
    let response = UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
      method: 'post',
      contentType: 'application/json; charset=utf-8',
      headers: { 'Authorization': 'Bearer ' + SLACK_BOT_TOKEN },
      payload: JSON.stringify({ channel: "#" + targetChannel, text: "<!channel>\n名前：" + finalName + "\n内容：" + message }),
      muteHttpExceptions: true
    });
    let result = {};
    try { result = JSON.parse(response.getContentText() || '{}'); } catch (e) {}

    if (!result.ok && result.error === "channel_not_found" && finalName) {
      const cleanName = finalName.replace(/\s/g, "");
      const res = UrlFetchApp.fetch(
        "https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=1000",
        { headers: { "Authorization": "Bearer " + SLACK_BOT_TOKEN }, muteHttpExceptions: true }
      );
      if (res.getResponseCode() !== 200) notifyApiError('Slack', 'conversations.list', finalName, res);
      const listBody = JSON.parse(res.getContentText() || '{}');
      if (!listBody.ok) notifyApiError('Slack', 'conversations.list', finalName, res);
      for (let ch of (listBody.channels || [])) {
        if (ch.name.replace(/\s/g, "").includes(cleanName)) { targetChannel = ch.name; break; }
      }
      // 2回目以降はエラー通知あり
      response = sendToSlack(targetChannel, finalName, message);
      result   = JSON.parse(response.getContentText());
    }

    if (!result.ok) sendToSlack(DEFAULT_CHANNEL, finalName, message);
  }
  if (event.message.type === 'image')   transferLineImageToSlack(event.message.id, targetChannel, finalName, LINE_ACCESS_TOKEN_STUDENT);
  if (event.message.type === 'file')    transferLineFileToSlack(event.message.id, event.message.fileName || 'file', targetChannel, finalName, LINE_ACCESS_TOKEN_STUDENT);
  if (event.message.type === 'sticker') sendToSlack(targetChannel, finalName, "【スタンプ】");
}

function handleParentLine(userId, message, sheet, values, event) {
  const profile = UrlFetchApp.fetch("https://api.line.me/v2/bot/profile/" + userId, {
    headers: { "Authorization": "Bearer " + LINE_ACCESS_TOKEN_PARENT }, muteHttpExceptions: true
  });
  if (profile.getResponseCode() !== 200) { notifyApiError('LINE', '保護者LINEプロフィール取得', userId, profile); return; }
  const displayName = JSON.parse(profile.getContentText()).displayName;

  let studentName = "";
  let foundInE    = false;
  for (let i = 1; i < values.length; i++) {
    if (values[i][4] === userId) {
      studentName = String(values[i][6] || "").trim();
      sheet.getRange(i + 1, 6).setValue(displayName);
      foundInE = true;
      break;
    }
  }
  if (!foundInE) {
    for (let i = 1; i < values.length; i++) {
      if (!values[i][4] || String(values[i][4]).trim() === "") {
        sheet.getRange(i + 1, 5).setValue(userId);
        sheet.getRange(i + 1, 6).setValue(displayName);
        break;
      }
    }
  }

  const name = studentName ? studentName + "　親" : displayName;
  if (event.message.type === 'text')    safeSlackPost(PARENT_CHANNEL_ID, "<!channel>\n名前：" + name + "\n内容：" + message, "保護者LINEからSlack転送");
  if (event.message.type === 'image')   transferLineImageToSlack(event.message.id, PARENT_CHANNEL_ID, name, LINE_ACCESS_TOKEN_PARENT);
  if (event.message.type === 'file')    transferLineFileToSlack(event.message.id, event.message.fileName || 'file', PARENT_CHANNEL_ID, name, LINE_ACCESS_TOKEN_PARENT);
  if (event.message.type === 'sticker') safeSlackPost(PARENT_CHANNEL_ID, "<!channel>\n名前：" + name + "\n内容：【スタンプ】", "保護者LINEスタンプからSlack転送");
}

// ─── Slack本文の解釈 ─────────────────────────────────────────────────

const SLACK_FORWARD_KEYWORDS = ["転送", "保護者", "全員"];

/** 本文からボット宛メンションを探す。<@ID> と <@ID|name> の両形式に対応 */
function findMentionedBotId_(text) {
  const raw = String(text || "");
  const ids = [BOT_USER_ID].concat(SLACK_LEGACY_BOT_USER_IDS).filter(Boolean);
  for (let i = 0; i < ids.length; i++) {
    if (new RegExp("<@" + ids[i] + "(?:\\|[^>]*)?>").test(raw)) return ids[i];
  }
  return null;
}

/** 宛先語の直後が区切り・文末・別の宛先語のときだけ、宛先語として認める */
function isForwardKeywordBoundary_(rest) {
  if (rest === "") return true;
  if (/^[\s　:：、,]/.test(rest)) return true;
  return SLACK_FORWARD_KEYWORDS.some(k => rest.indexOf(k) === 0);
}

/**
 * Slack本文を「宛先指定」と「本文」に分解する。
 *
 * 宛先語（転送 / 保護者 / 全員）は、メンションを除いた文頭に単語として並んでいる
 * ものだけを見る。文中に同じ語があっても宛先判定にも本文にも影響しない。
 *   「@bot 転送 保護者会は明日です」→ 生徒へ「保護者会は明日です」
 *   「@bot 保護者から連絡がありました」→ null（転送しない）
 *
 * 単純な indexOf("転送") や replace("転送", "") では、本文中の語を宛先と誤認したり
 * 本文から文字を削ってしまう。
 *
 * @return {?{isBoth:boolean, isParent:boolean, isStudent:boolean, body:string}}
 */
function parseSlackForwardCommand_(text) {
  const raw = String(text || "");
  if (!findMentionedBotId_(raw)) return null;

  let rest = raw.replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, " ").replace(/^[\s　]+/, "");

  const found = {};
  for (;;) {
    const hit = SLACK_FORWARD_KEYWORDS.find(k =>
      rest.indexOf(k) === 0 && isForwardKeywordBoundary_(rest.slice(k.length))
    );
    if (!hit) break;
    found[hit] = true;
    rest = rest.slice(hit.length).replace(/^[\s　:：、,]+/, "");
  }
  if (!found["転送"] && !found["保護者"] && !found["全員"]) return null;

  const isBoth   = !!found["全員"];
  const isParent = !isBoth && !!found["保護者"];
  return { isBoth: isBoth, isParent: isParent, isStudent: !isBoth && !isParent, body: rest.trim() };
}

/**
 * Slackの絵文字コード（"1f647-200d-2642-fe0f"）を実際の文字にする。
 * 読めない値なら空文字を返し、呼び出し側で「原文のまま残す」判断に使う。
 */
function codePointsToChar_(unicode) {
  const parts = String(unicode || "").split("-");
  const codes = [];
  for (let i = 0; i < parts.length; i++) {
    if (!/^[0-9a-f]{1,6}$/i.test(parts[i])) return "";
    const n = parseInt(parts[i], 16);
    if (!(n >= 0 && n <= 0x10FFFF)) return "";
    codes.push(n);
  }
  if (!codes.length) return "";
  try { return String.fromCodePoint.apply(null, codes); }
  catch (err) { return ""; }
}

/**
 * Slackがイベントに載せてくる blocks から「絵文字名 → 置換後の文字列」を作る。
 *
 * blocksはSlack自身がその投稿をどう解釈したかの記録なので、変換表として最も正確
 * （こちらで絵文字名の辞書を抱え込まなくて済む）。
 * ・標準絵文字     … {type:"emoji", name:"bow", unicode:"1f647-…"} → その文字
 * ・カスタム絵文字 … unicodeを持たない。LINEでは表示できないので空文字＝削除する
 *
 * ここに載らなかった :xxx: は絵文字ではないので、呼び出し側で一切触らない
 * （"16:30:45" のような時刻表記を壊さないため）。
 */
function buildSlackEmojiMap_(blocks) {
  const map = Object.create(null);
  const walk = els => {
    if (!Array.isArray(els)) return;
    els.forEach(el => {
      if (!el || typeof el !== "object") return;
      if (el.type === "emoji" && el.name) {
        const ch = el.unicode ? codePointsToChar_(el.unicode) : "";
        // unicodeが読めなかった標準絵文字は原文を残したいので登録しない
        if (ch || !el.unicode) map[el.name] = ch;
      }
      walk(el.elements);
    });
  };
  walk(blocks);
  return map;
}

/**
 * :bow: のようなショートコードをUnicode絵文字に置き換える。
 *
 * **探すパターンは変換表のキーから組み立てる。** ":任意の文字列:" を探す作りにすると、
 * 「https://…です:pray:」の https: から です: までを一続きとして食ってしまい、
 * その中の絵文字を取りこぼす。時刻の "16:30:45" を壊さないためでもある。
 */
function replaceSlackEmoji_(text, emojiMap) {
  const map   = emojiMap || Object.create(null);
  const names = Object.keys(map);
  let out = String(text || "");
  if (names.length) {
    const pattern = names.map(n => n.replace(/[.*+?^${}()|[\]\\\-]/g, "\\$&")).join("|");
    out = out.replace(new RegExp(":(" + pattern + "):", "g"), (m, name) => map[name]);
  }
  return out.replace(/:skin-tone-[1-6]:/g, "");   // 肌の色の指定は絵文字本体に含まれている
}

/**
 * Slack記法をLINEで読める素のテキストに直す。
 * ・<https://x> / <https://x|ラベル> … リンク記法の山括弧を外す
 * ・<mailto:a@b|a@b> <tel:…>        … アドレス・番号だけにする
 * ・<#C123|general>                 … #general（名前が無ければ消す）
 * ・<!channel> <!here>              … LINEでは意味がないので消す
 * ・&amp; &lt; &gt;                 … Slackがエスケープするのはこの3文字だけ
 *
 * **山括弧を外してからデコードする。** 逆にすると、本文に書かれた
 * 「&lt;https://…&gt;」がリンク記法として解釈されてしまう。
 */
function unescapeSlackText_(text) {
  let out = String(text || "");

  out = out.replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (m, label) => label || "");
  out = out.replace(/<!(?:channel|here|everyone)(?:\|[^>]*)?>/g, "");
  out = out.replace(/<#[A-Z0-9]+(?:\|([^>]*))?>/g, (m, name) => name ? "#" + name : "");
  out = out.replace(/<(?:mailto|tel):([^>|]+)(?:\|[^>]*)?>/g, "$1");

  out = out.replace(/<((?:https?|ftp):\/\/[^>|]+)(?:\|([^>]*))?>/g, (m, url, label) => {
    const plain = String(label || "").trim();
    if (!plain) return url;
    // Slackが表示用にURLを切り詰めただけのラベルなら、URLだけでよい
    const core = plain.replace(/[…\.]+$/, "");
    if (core.length >= 5 && url.indexOf(core) >= 0) return url;
    return plain + " " + url;   // LINEではリンクにできないのでURLも残す
  });

  return out.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

/** Slackの投稿本文を、LINEに送れる素のテキストにする */
function toLineText_(text, blocks) {
  return unescapeSlackText_(replaceSlackEmoji_(text, buildSlackEmojiMap_(blocks)));
}

// ─── Slack→LINE転送 ──────────────────────────────────────────────────

/**
 * 投稿の編集（message_changed）は転送されないので、それを知らせる。
 * リンク展開などでも message_changed は飛ぶため、
 * 「人が編集した」かつ「本文が実際に変わった」かつ「ボット宛メンションがある」ときだけ通知する。
 */
function notifyEditedNotForwarded_(event) {
  const msg  = event.message || {};
  const prev = event.previous_message || {};
  if (msg.bot_id || msg.subtype === "bot_message") return;
  if (!msg.edited) return;
  const newText = String(msg.text || "");
  if (newText === String(prev.text || "")) return;
  if (!findMentionedBotId_(newText)) return;
  notifyForwardFailure_(event.channel,
    "投稿を編集しても転送されません（編集前の内容がLINEに届いている場合があります）。\n" +
    "編集ではなく、新しいメッセージとして投稿し直してください。");
}

/** 転送できなかったことを、投稿されたチャンネル自体に知らせる */
function notifyForwardFailure_(channel, reason) {
  safeSlackPost(channel, "⚠️ LINEに転送されていません\n" + reason, "転送失敗通知");
}

/**
 * チャンネル名に対応するLINE IDを lineシートから拾う。
 * ・完全一致を優先し、1件も無ければ部分一致に落とす
 *   （「山田」と「山田太郎」のような包含関係で他人に飛ぶのを防ぐ）
 * ・同じ氏名の行が複数あれば全員分を返す（保護者が父母2人など）
 * ・同一UIDの重複登録は1件にまとめる
 * ・別々の氏名が同時に一致したときは送らず conflict に氏名を入れて返す
 * @return {{ids: string[], name: string, conflict: string[]}}
 */
function lookupLineIds_(values, channelName, nameCol, idCol) {
  const cleanCh = String(channelName || "").replace(/\s/g, "");
  const exact   = {};
  const partial = {};
  for (let i = 1; i < values.length; i++) {
    const name = String(values[i][nameCol] || "").replace(/\s/g, "");
    const id   = String(values[i][idCol]   || "").trim();
    if (!name || !id) continue;
    if (cleanCh === name)            (exact[name]   = exact[name]   || []).push(id);
    else if (cleanCh.includes(name)) (partial[name] = partial[name] || []).push(id);
  }
  const hits  = Object.keys(exact).length ? exact : partial;
  const names = Object.keys(hits);
  if (names.length === 0) return { ids: [], name: "", conflict: [] };

  const ids = [];
  names.forEach(n => hits[n].forEach(id => { if (ids.indexOf(id) === -1) ids.push(id); }));
  // 氏名の表記が複数あってもUIDが1つなら同一人物（表記ゆれ対策の複数行登録）とみなして送る。
  // 別々のUIDにまたがったときだけ、別人の可能性があるので送らない。
  if (names.length > 1 && ids.length > 1) return { ids: [], name: "", conflict: names };
  return { ids: ids, name: names.join("・"), conflict: [] };
}

/** 転送用のLINE送信。失敗したらそのチャンネルに知らせる */
function pushForwardLine_(to, msg, token, action, label, channel) {
  const res  = safeLinePush(to, msg, token, action);
  const code = res.getResponseCode();
  if (code === 200) return true;
  notifyForwardFailure_(channel, `${label}へのLINE送信に失敗しました（HTTP ${code}）\n${res.getContentText()}`);
  return false;
}

function handleSlackToLine(event, forwardCmd) {
  const cmd = forwardCmd || parseSlackForwardCommand_(event.text || "");
  if (!cmd) return;
  const isBothMode    = cmd.isBoth;
  const isParentMode  = cmd.isParent;
  const isStudentMode = cmd.isStudent;

  // Slackの本文は絵文字が :bow:、URLが <https://…>、& が &amp; のまま来るので、
  // LINEで読める素のテキストに直してから送る。
  const cleanMessage = toLineText_(cmd.body, event.blocks);

  const profileRes = UrlFetchApp.fetch("https://slack.com/api/users.info?user=" + event.user, {
    headers: { "Authorization": "Bearer " + SLACK_BOT_TOKEN }, muteHttpExceptions: true
  });
  if (profileRes.getResponseCode() !== 200) { notifyApiError('Slack', 'users.info', event.user, profileRes); return; }
  const profileBody = JSON.parse(profileRes.getContentText() || '{}');
  if (!profileBody.ok) { notifyApiError('Slack', 'users.info', event.user, profileRes); return; }
  const senderName = profileBody.user.real_name || "スタッフ";

  // 投稿されたチャンネルだけを直接引く。
  // conversations.list は1000件の頭打ちとページングの問題があるためここでは使わない。
  const chRes = UrlFetchApp.fetch(
    "https://slack.com/api/conversations.info?channel=" + encodeURIComponent(event.channel),
    { headers: { "Authorization": "Bearer " + SLACK_BOT_TOKEN }, muteHttpExceptions: true }
  );
  if (chRes.getResponseCode() !== 200) { notifyApiError('Slack', 'conversations.info', event.channel, chRes); return; }
  const chBody = JSON.parse(chRes.getContentText() || '{}');
  const channelName = chBody.ok && chBody.channel ? String(chBody.channel.name || "") : "";
  if (!channelName) {
    notifyApiError('Slack', 'conversations.info', event.channel, chRes);
    notifyForwardFailure_(event.channel,
      `このチャンネルの情報を取得できませんでした（${chBody.error || "チャンネル名が取得できません"}）。`);
    return;
  }

  const sheet  = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(LINE_SHEET_NAME);
  const values = sheet.getDataRange().getValues();

  const needStudent = isStudentMode || isBothMode;
  const needParent  = isParentMode  || isBothMode;
  const studentHit  = lookupLineIds_(values, channelName, 2, 0);
  const parentHit   = lookupLineIds_(values, channelName, 6, 4);

  if (needStudent && studentHit.conflict.length) {
    notifyForwardFailure_(event.channel,
      `チャンネル名「${channelName}」に複数の氏名が一致しました（${studentHit.conflict.join("・")}）。` +
      `誤送信を避けるため送信していません。lineシートの氏名を確認してください。`);
    return;
  }
  if (needParent && parentHit.conflict.length) {
    notifyForwardFailure_(event.channel,
      `チャンネル名「${channelName}」に複数の氏名（保護者側）が一致しました（${parentHit.conflict.join("・")}）。` +
      `誤送信を避けるため送信していません。lineシートの氏名を確認してください。`);
    return;
  }

  const studentLineIds = studentHit.ids;
  const parentLineIds  = parentHit.ids;

  if (!studentLineIds.length && !parentLineIds.length) {
    notifyForwardFailure_(event.channel, `チャンネル名「${channelName}」に一致する行がlineシートに見つかりませんでした。`);
    return;
  }
  if (needStudent && !studentLineIds.length) {
    notifyForwardFailure_(event.channel, `生徒のLINE IDがlineシートに見つかりませんでした（チャンネル名：${channelName}）。生徒には届いていません。`);
  }
  if (needParent && !parentLineIds.length) {
    notifyForwardFailure_(event.channel, `保護者のLINE IDがlineシートに見つかりませんでした（チャンネル名：${channelName}）。保護者には届いていません。`);
  }

  const studentLabel = i => `生徒${studentLineIds.length > 1 ? "(" + (i + 1) + "人目)" : ""}`;
  const parentLabel  = i => `保護者${parentLineIds.length  > 1 ? "(" + (i + 1) + "人目)" : ""}`;

  if (cleanMessage) {
    if (needStudent) {
      studentLineIds.forEach((id, i) =>
        pushForwardLine_(id, cleanMessage, LINE_ACCESS_TOKEN_STUDENT, "Slackから生徒LINE転送", studentLabel(i), event.channel));
    }
    if (needParent) {
      parentLineIds.forEach((id, i) =>
        pushForwardLine_(id, cleanMessage, LINE_ACCESS_TOKEN_PARENT, "Slackから保護者LINE転送", parentLabel(i), event.channel));
    }
  }

  let fileIds = (event.files || []).map(f => f.id).filter(Boolean);
  if (fileIds.length === 0 && event.file_id)               fileIds = [event.file_id];
  if (fileIds.length === 0 && event.file && event.file.id) fileIds = [event.file.id];

  for (const fileId of fileIds) {
    try {
      const infoRes  = UrlFetchApp.fetch("https://slack.com/api/files.info?file=" + fileId, {
        headers: { "Authorization": "Bearer " + SLACK_BOT_TOKEN }, muteHttpExceptions: true
      });
      const fileInfo = JSON.parse(infoRes.getContentText() || '{}');
      if (infoRes.getResponseCode() !== 200 || !fileInfo.ok) { notifyApiError('Slack', 'files.info', fileId, infoRes); continue; }

      const file        = fileInfo.file;
      const downloadUrl = file.url_private_download || file.url_private;
      const fileRes     = UrlFetchApp.fetch(downloadUrl, {
        headers: { "Authorization": "Bearer " + SLACK_BOT_TOKEN }, muteHttpExceptions: true
      });
      if (fileRes.getResponseCode() !== 200) { notifyApiError('Slack', 'SlackファイルDL', fileId, fileRes); continue; }

      const folder    = DriveApp.getFolderById(DRIVE_FOLDER_ID);
      const driveFile = folder.createFile(fileRes.getBlob().setName(file.name));
      driveFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      const fileMsg = `【${senderName}】からファイルが届きました📄\nファイル名：${file.name}\n${driveFile.getUrl()}`;

      if (needStudent) {
        studentLineIds.forEach((id, i) =>
          pushForwardLine_(id, fileMsg, LINE_ACCESS_TOKEN_STUDENT, "SlackファイルをLINE転送(生徒)", studentLabel(i), event.channel));
      }
      if (needParent) {
        parentLineIds.forEach((id, i) =>
          pushForwardLine_(id, fileMsg, LINE_ACCESS_TOKEN_PARENT, "SlackファイルをLINE転送(保護者)", parentLabel(i), event.channel));
      }
    } catch (err) {
      Logger.log("ファイル転送エラー: " + err);
      notifyApiError('LINE/Slack', 'SlackファイルをLINE転送', fileId, null, String(err));
      safeSlackPost(event.channel, "⚠️ ファイルの転送に失敗しました：" + fileId + "\n" + err, "Slackファイル転送失敗通知");
    }
  }
}

// ─── 入退室管理 ──────────────────────────────────────────────────────

function checkCheckin() {
  syncStudentLineIds();
  const ss        = SpreadsheetApp.getActiveSpreadsheet();
  const sheet     = ss.getSheetByName(SHEET_NAME);
  const data      = sheet.getDataRange().getValues();
  const today     = getTodayStr();
  const dayOfWeek = getTodayDayOfWeek();
  const now       = new Date();
  const nowMin    = now.getHours() * 60 + now.getMinutes();

  for (let i = 1; i < data.length; i++) {
    const name       = String(data[i][COL.NAME]).trim();
    const targetDays = String(data[i][COL.DAY_OF_WEEK]);
    if (!name || targetDays.indexOf(dayOfWeek) === -1) continue;
    if (String(data[i][COL.ABSENT]).trim() === '休') continue;

    if (data[i][COL.CHECKIN]) {
      sheet.getRange(i + 1, COL.NAME + 1).setBackground(null);
      if (data[i][COL.PARENT_CHECKIN_NOTIF] !== '通知済') {
        const checkinTime = data[i][COL.CHECKIN] instanceof Date
          ? Utilities.formatDate(data[i][COL.CHECKIN], 'Asia/Tokyo', 'HH:mm')
          : String(data[i][COL.CHECKIN]).trim();
        const parentId = String(data[i][COL.PARENT_LINE_ID] || "").trim();
        if (parentId.length > 10) {
          const ok = sendLineChecked(parentId, `【${SCHOOL_NAME}】\n${name}さんが${checkinTime}に登校しました。`, LINE_ACCESS_TOKEN_PARENT, name, '登校通知(保護者)');
          if (ok) sheet.getRange(i + 1, COL.PARENT_CHECKIN_NOTIF + 1).setValue('通知済');
        }
      }
      continue;
    }

    const threads = GmailApp.search(`subject:(${name} ${CHECKIN_SUBJECT_SUFFIX}) after:${today}`);
    if (threads.length > 0) {
      const timeStr = Utilities.formatDate(threads[0].getMessages()[0].getDate(), 'Asia/Tokyo', 'HH:mm');
      sheet.getRange(i + 1, COL.CHECKIN + 1).setValue(timeStr);
      sheet.getRange(i + 1, COL.NAME + 1).setBackground(null);
      const parentId = String(data[i][COL.PARENT_LINE_ID] || "").trim();
      if (parentId.length > 10 && data[i][COL.PARENT_CHECKIN_NOTIF] !== '通知済') {
        const ok = sendLineChecked(parentId, `【${SCHOOL_NAME}】\n${name}さんが${timeStr}に登校しました。`, LINE_ACCESS_TOKEN_PARENT, name, '登校通知(保護者)');
        if (ok) sheet.getRange(i + 1, COL.PARENT_CHECKIN_NOTIF + 1).setValue('通知済');
      }
      continue;
    }

    const promiseMin = timeToMinutes(data[i][COL.PROMISE_IN]);
    if (!isNaN(promiseMin) && nowMin - promiseMin >= 10) {
      sheet.getRange(i + 1, COL.NAME + 1).setBackground('#ffcccc');
      if (data[i][COL.STUDENT_LATE_NOTIF] !== '通知済') {
        const ok = sendLineChecked(data[i][COL.STUDENT_LINE_ID], `【${SCHOOL_NAME}】\n${name}さん、約束から10分経ちました。自習室に来てください！`, LINE_ACCESS_TOKEN_STUDENT, name, '遅刻通知(本人)');
        if (ok) {
          sheet.getRange(i + 1, COL.STUDENT_LATE_NOTIF + 1).setValue('通知済');
          const promiseTime = String(data[i][COL.PROMISE_IN] instanceof Date
            ? Utilities.formatDate(data[i][COL.PROMISE_IN], 'Asia/Tokyo', 'HH:mm')
            : data[i][COL.PROMISE_IN]).trim();
          safeSlackPost(LATE_NOTIFY_CHANNEL_ID, `⚠️ ${name}さんが約束時間（${promiseTime}）から10分経過しましたが未登校です。`, "未登校Slack通知");
        }
      }
      if (data[i][COL.PARENT_LATE_NOTIF] !== '通知済' && String(data[i][COL.PARENT_LINE_ID]).length > 10) {
        const ok = sendLineChecked(data[i][COL.PARENT_LINE_ID], `【${SCHOOL_NAME}】\n${name}さんが約束時間から10分経ちましたが未登校です。`, LINE_ACCESS_TOKEN_PARENT, name, '遅刻通知(保護者)');
        if (ok) sheet.getRange(i + 1, COL.PARENT_LATE_NOTIF + 1).setValue('通知済');
      }
    }
  }
}

function checkCheckout() {
  const ss        = SpreadsheetApp.getActiveSpreadsheet();
  const sheet     = ss.getSheetByName(SHEET_NAME);
  const data      = sheet.getDataRange().getValues();
  const today     = getTodayStr();
  const dayOfWeek = getTodayDayOfWeek();
  const now       = new Date();
  const nowMin    = now.getHours() * 60 + now.getMinutes();

  for (let i = 1; i < data.length; i++) {
    const name = String(data[i][COL.NAME]).trim();
    if (!name || String(data[i][COL.DAY_OF_WEEK]).indexOf(dayOfWeek) === -1) continue;
    if (!data[i][COL.CHECKIN]) continue;
    if (String(data[i][COL.ABSENT]).trim() === '休') continue;

    if (!data[i][COL.CHECKOUT]) {
      const threads = GmailApp.search(`subject:(${name} ${CHECKOUT_SUBJECT_SUFFIX}) after:${today}`);
      if (threads.length > 0) {
        const timeStr = Utilities.formatDate(threads[0].getMessages()[0].getDate(), 'Asia/Tokyo', 'HH:mm');
        sheet.getRange(i + 1, COL.CHECKOUT + 1).setValue(timeStr);
        if (String(data[i][COL.PARENT_LINE_ID]).length > 10) {
          const ok = sendLineChecked(data[i][COL.PARENT_LINE_ID], `【${SCHOOL_NAME}】\n${name}さんが${timeStr}に下校しました。`, LINE_ACCESS_TOKEN_PARENT, name, '下校通知(保護者)');
          if (ok) sheet.getRange(i + 1, COL.PARENT_OUT_NOTIF + 1).setValue('退校通知済');
        }
      }
    }

    const endMin = timeToMinutes(data[i][COL.PROMISE_OUT]);
    if (!data[i][COL.CHECKOUT] && !isNaN(endMin) && nowMin >= endMin - 10 && nowMin <= endMin - 5 && data[i][COL.STUDENT_OUT_NOTIF] !== '退校通知済') {
      const ok = sendLineChecked(data[i][COL.STUDENT_LINE_ID], `【${SCHOOL_NAME}】\n${name}さん、まもなく終了時間です。今日の振り返りを記入してから帰りましょう。お疲れ様でした！`, LINE_ACCESS_TOKEN_STUDENT, name, '下校前通知(本人)');
      if (ok) sheet.getRange(i + 1, COL.STUDENT_OUT_NOTIF + 1).setValue('退校通知済');
    }
  }
}

/**
 * 転送でDriveに残ったファイルを片付ける。
 * 転送のたびに「リンクを知っている全員が閲覧可」のファイルが増えるので、
 * 一定日数で自動的にゴミ箱へ移す。専用トリガーは増やさず日次処理に相乗りさせる。
 */
function cleanupForwardedFiles_() {
  if (!DRIVE_FOLDER_ID) return;
  const limit = new Date(Date.now() - FORWARD_FILE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const files = DriveApp.getFolderById(DRIVE_FOLDER_ID).getFiles();
  let trashed = 0;
  while (files.hasNext()) {
    const file = files.next();
    try {
      if (file.isTrashed() || file.getDateCreated() > limit) continue;
      file.setTrashed(true);
      trashed++;
    } catch (err) {
      Logger.log("転送ファイルの片付けに失敗: " + file.getName() + " / " + err);
    }
  }
  if (trashed) Logger.log(`転送ファイル ${trashed} 件をゴミ箱へ移しました（${FORWARD_FILE_RETENTION_DAYS}日経過分）`);
}

function resetDailyFlags() {
  const sheet   = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return;
  const numRows = lastRow - 1;
  sheet.getRange(2, COL.CHECKIN + 1, numRows, 1).clearContent();
  sheet.getRange(2, COL.CHECKOUT + 1, numRows, 1).clearContent();
  sheet.getRange(2, COL.PARENT_CHECKIN_NOTIF + 1, numRows, 5).clearContent();
  sheet.getRange(2, COL.NAME + 1, numRows, 1).setBackground(null);

  // 送信失敗の通知抑止フラグは日付が変われば不要
  const props = PropertiesService.getScriptProperties();
  props.getKeys().filter(k => k.startsWith('fail_notif_')).forEach(k => props.deleteProperty(k));

  try { cleanupForwardedFiles_(); } catch (err) { Logger.log('転送ファイルの片付けで例外: ' + err); }
}

// ─── ユーティリティ ──────────────────────────────────────────────────

function sendToSlack(channel, name, message) {
  return safeSlackPost("#" + channel, "<!channel>\n名前：" + name + "\n内容：" + message, "sendToSlack");
}

function transferLineImageToSlack(messageId, channel, senderName, token) {
  try {
    const lineRes = UrlFetchApp.fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
      headers: { 'Authorization': `Bearer ${token}` }, muteHttpExceptions: true
    });
    if (lineRes.getResponseCode() !== 200) { notifyApiError('LINE', 'LINE画像取得', messageId, lineRes); return; }
    const folder    = DriveApp.getFolderById(DRIVE_FOLDER_ID);
    const driveFile = folder.createFile(lineRes.getBlob().setName(`line_image_${messageId}.jpg`));
    driveFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    safeSlackPost(channel, `【${senderName}】から画像が届きました📷\n${driveFile.getUrl()}`, 'LINE画像をSlack転送');
  } catch (err) {
    notifyApiError('LINE/Slack', '画像転送エラー', senderName, null, String(err));
  }
}

function transferLineFileToSlack(messageId, fileName, channel, senderName, token) {
  try {
    const lineRes = UrlFetchApp.fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
      headers: { 'Authorization': `Bearer ${token}` }, muteHttpExceptions: true
    });
    if (lineRes.getResponseCode() !== 200) { notifyApiError('LINE', 'LINEファイル取得', messageId, lineRes); return; }
    const folder    = DriveApp.getFolderById(DRIVE_FOLDER_ID);
    const driveFile = folder.createFile(lineRes.getBlob().setName(fileName));
    driveFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    safeSlackPost(channel, `【${senderName}】からファイルが届きました📄\nファイル名：${fileName}\n${driveFile.getUrl()}`, 'LINEファイルをSlack転送');
  } catch (err) {
    notifyApiError('LINE/Slack', 'ファイル転送エラー', senderName, null, String(err));
  }
}

function timeToMinutes(val) {
  if (val instanceof Date)     return val.getHours() * 60 + val.getMinutes();
  if (typeof val === 'number') return Math.floor(val * 24 * 60);
  const p = String(val).split(':');
  return p.length < 2 ? NaN : parseInt(p[0]) * 60 + parseInt(p[1]);
}

function getTodayStr() {
  return Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd');
}

function getTodayDayOfWeek() {
  const val = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME).getRange('A1').getValue();
  const m   = String(val).match(/\(([日月火水木金土])\)/);
  return m ? m[1] : ['日', '月', '火', '水', '木', '金', '土'][new Date().getDay()];
}

// ─── トリガー管理 ────────────────────────────────────────────────────

/**
 * トリガーを作り直す。**この関数自身をトリガーに登録しないこと。**
 * 時間主導トリガーから呼ぶと、実行のたびに新しいトリガーが増え続け、
 * プロジェクトの上限に達してすべての定期実行が止まる。
 * 手動実行のときだけ引数が渡らないことを利用して、トリガー経由の実行を弾く。
 */
function setupTriggers(e) {
  if (e) {
    Logger.log('setupTriggers は手動実行専用です。トリガーからは実行できません');
    return;
  }
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkCheckin').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('checkCheckout').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('resetDailyFlags').timeBased().atHour(0).nearMinute(0).everyDays(1).create();
}

function cleanupTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
}
