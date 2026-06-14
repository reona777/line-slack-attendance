// LINE × Slack 統合スクリプト
// 生徒・保護者・公式LINEとSlackを双方向に連携し、入退室管理・遅刻通知を自動化する。

const PROPS = PropertiesService.getScriptProperties();

// LINE Channel Access Tokens
const LINE_ACCESS_TOKEN_STUDENT  = PROPS.getProperty('LINE_ACCESS_TOKEN_STUDENT');
const LINE_ACCESS_TOKEN_PARENT   = PROPS.getProperty('LINE_ACCESS_TOKEN_PARENT');
const LINE_ACCESS_TOKEN_OFFICIAL = PROPS.getProperty('LINE_ACCESS_TOKEN_OFFICIAL');

// Slack
const SLACK_BOT_TOKEN = PROPS.getProperty('SLACK_BOT_TOKEN');
const BOT_USER_ID         = PROPS.getProperty('BOT_USER_ID');
const PARENT_BOT_USER_ID  = PROPS.getProperty('PARENT_BOT_USER_ID');
const OFFICIAL_BOT_USER_ID = PROPS.getProperty('OFFICIAL_BOT_USER_ID');
const PARENT_CHANNEL_ID        = PROPS.getProperty('PARENT_CHANNEL_ID');
const OFFICIAL_LINE_CHANNEL_ID = PROPS.getProperty('OFFICIAL_LINE_CHANNEL_ID');
const LATE_NOTIFY_CHANNEL_ID   = PROPS.getProperty('LATE_NOTIFY_CHANNEL_ID');
const ERROR_NOTIFY_CHANNEL_ID  = PROPS.getProperty('ERROR_NOTIFY_CHANNEL_ID');

// Spreadsheet / Drive
const SPREADSHEET_ID  = PROPS.getProperty('SPREADSHEET_ID');
const DRIVE_FOLDER_ID = PROPS.getProperty('DRIVE_FOLDER_ID');

// Sheet names
const SHEET_NAME      = PROPS.getProperty('ATTENDANCE_SHEET_NAME') || '出席管理';
const LINE_SHEET_NAME = PROPS.getProperty('LINE_SHEET_NAME')        || 'line';

// Defaults
const DEFAULT_CHANNEL = PROPS.getProperty('DEFAULT_CHANNEL') || 'line-general';
const SCHOOL_NAME     = PROPS.getProperty('SCHOOL_NAME')     || '自習室';

// Gmail subject patterns for check-in / check-out detection
const CHECKIN_SUBJECT_SUFFIX  = PROPS.getProperty('CHECKIN_SUBJECT_SUFFIX')  || '登校お知らせ';
const CHECKOUT_SUBJECT_SUFFIX = PROPS.getProperty('CHECKOUT_SUBJECT_SUFFIX') || '下校お知らせ';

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

function safeLinePush(to, msg, token, action) {
  try {
    if (!to || String(to).length < 10) {
      notifyApiError('LINE', action || 'push message', to, null, 'LINE IDが空または不正です');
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
      notifyApiError('LINE', action || 'push message', to, res);
    }
    return res;
  } catch (err) {
    notifyApiError('LINE', action || 'push message', to, null, String(err));
    return makeErrorResponse(String(err));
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

function isParentLineUserId_(lineUserId) {
  const ss        = SpreadsheetApp.openById(SPREADSHEET_ID);
  const lineSheet = ss.getSheetByName(LINE_SHEET_NAME);
  const lineValues = lineSheet.getDataRange().getValues();
  const target = String(lineUserId || "").trim();
  if (!target) return false;
  for (let i = 1; i < lineValues.length; i++) {
    const parentUid = String(lineValues[i][4] || "").trim();
    if (parentUid && parentUid === target) return true;
  }
  return false;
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

function isDuplicate(spreadsheetId, eventId) {
  const ss    = SpreadsheetApp.openById(spreadsheetId);
  const sheet = ss.getSheetByName("イベントID");
  if (!sheet) return false;
  return sheet.getDataRange().getValues().some(row => row[0] === eventId);
}

function saveEventId(spreadsheetId, eventId) {
  const ss = SpreadsheetApp.openById(spreadsheetId);
  let sheet = ss.getSheetByName("イベントID");
  if (!sheet) sheet = ss.insertSheet("イベントID");
  sheet.appendRow([eventId, new Date()]);
  const lastRow = sheet.getLastRow();
  if (lastRow > 500) sheet.deleteRows(1, 500);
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

function doGet(e) {
  const callback   = e && e.parameter ? e.parameter.callback : "";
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
  const data = JSON.parse(e.postData.contents);

  // LINE一括送信
  if (data.students) {
    const results = data.students.map(s => {
      try {
        const lineUserId = String(s.lineUserId || "").trim();
        const isParent   = isParentLineUserId_(lineUserId);
        const token      = isParent ? LINE_ACCESS_TOKEN_PARENT : LINE_ACCESS_TOKEN_STUDENT;
        const action     = isParent ? `保護者LINE送信: ${s.name}` : `生徒LINE送信: ${s.name}`;
        const res        = safeLinePush(lineUserId, s.message, token, action);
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
        return { name: s.name, status: 'failed', recipient: isParent ? 'parent' : 'student', error: friendlyMsg, code };
      } catch (err) {
        notifyApiError('LINE', `LINE送信: ${s.name}`, s.lineUserId, null, String(err));
        return { name: s.name, status: 'failed', error: String(err) };
      }
    });
    return ContentService.createTextOutput(JSON.stringify({ results })).setMimeType(ContentService.MimeType.JSON);
  }

  // Slack Event API 署名検証
  if (data.type === "url_verification") {
    return ContentService.createTextOutput(JSON.stringify({ challenge: data.challenge })).setMimeType(ContentService.MimeType.JSON);
  }

  // Slackからのメッセージ（Slack→LINE転送）
  if (data.event && data.event.type === "message" && !data.event.bot_id) {
    const subtype = data.event.subtype || "";
    if (subtype !== "" && subtype !== "file_share") return ContentService.createTextOutput("OK");

    const eventId = data.event_id || data.event.ts;
    if (isDuplicate(SPREADSHEET_ID, eventId)) return ContentService.createTextOutput("OK");
    saveEventId(SPREADSHEET_ID, eventId);

    const text = data.event.text || "";
    if (text.includes("<@" + BOT_USER_ID + ">") && text.includes("転送")) handleSlackToLine(data.event);
    return ContentService.createTextOutput("OK");
  }

  // LINEからのWebhook（生徒・保護者・公式）
  if (data.events) {
    const sheet  = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(LINE_SHEET_NAME);
    const values = sheet.getDataRange().getValues();
    const isParentWebhook   = (data.destination === PARENT_BOT_USER_ID);
    const isOfficialWebhook = (data.destination === OFFICIAL_BOT_USER_ID);

    data.events.forEach(event => {
      if (event.type === "message" && ["text","image","file","sticker"].includes(event.message.type)) {
        const userId  = event.source.userId;
        const message = event.message.text || "";
        if      (isOfficialWebhook) handleOfficialLine(userId, message, event);
        else if (isParentWebhook)   handleParentLine(userId, message, sheet, values, event);
        else                        handleStudentLine(userId, message, sheet, values, event);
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
    let response = sendToSlack(targetChannel, finalName, message);
    let result   = JSON.parse(response.getContentText());

    if (!result.ok && result.error === "channel_not_found" && finalName) {
      const cleanName = finalName.replace(/\s/g, "");
      const res = UrlFetchApp.fetch(
        "https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=1000",
        { headers: { "Authorization": "Bearer " + SLACK_BOT_TOKEN }, muteHttpExceptions: true }
      );
      const channels = (JSON.parse(res.getContentText() || '{}').channels || []);
      for (let ch of channels) {
        if (ch.name.replace(/\s/g, "").includes(cleanName)) { targetChannel = ch.name; break; }
      }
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

// ─── Slack→LINE転送 ──────────────────────────────────────────────────

function handleSlackToLine(event) {
  const text         = event.text || "";
  const cleanMessage = text.replace(/<@[A-Z0-9]+>/g, "").replace("転送", "").trim();

  const profileRes = UrlFetchApp.fetch("https://slack.com/api/users.info?user=" + event.user, {
    headers: { "Authorization": "Bearer " + SLACK_BOT_TOKEN }, muteHttpExceptions: true
  });
  if (profileRes.getResponseCode() !== 200) { notifyApiError('Slack', 'users.info', event.user, profileRes); return; }
  const senderName = JSON.parse(profileRes.getContentText() || '{}').user?.real_name || "スタッフ";

  const chRes = UrlFetchApp.fetch(
    "https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=1000",
    { headers: { "Authorization": "Bearer " + SLACK_BOT_TOKEN }, muteHttpExceptions: true }
  );
  const channels    = JSON.parse(chRes.getContentText() || '{}').channels || [];
  let   channelName = null;
  for (let ch of channels) { if (ch.id === event.channel) { channelName = ch.name; break; } }
  if (!channelName) return;

  const sheet  = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(LINE_SHEET_NAME);
  const values = sheet.getDataRange().getValues();
  let lineUserId = null;

  for (let i = 1; i < values.length; i++) {
    const cCol         = (values[i][2] || "").replace(/\s/g, "");
    const cleanChannel = channelName.replace(/\s/g, "");
    if (cCol !== "" && cleanChannel.includes(cCol)) { lineUserId = values[i][0]; break; }
  }

  if (!lineUserId) {
    safeSlackPost(event.channel, "⚠️ LINE ID不明のため転送できませんでした。", "SlackからLINE転送: LINE ID不明通知");
    return;
  }

  if (cleanMessage) safeLinePush(lineUserId, cleanMessage + "（" + senderName + "）", LINE_ACCESS_TOKEN_STUDENT, "Slackから生徒LINE転送");

  let fileIds = (event.files || []).map(f => f.id).filter(Boolean);
  if (fileIds.length === 0 && event.file_id)               fileIds = [event.file_id];
  if (fileIds.length === 0 && event.file && event.file.id) fileIds = [event.file.id];

  for (const fileId of fileIds) {
    try {
      const infoRes  = UrlFetchApp.fetch("https://slack.com/api/files.info?file=" + fileId, {
        headers: { "Authorization": "Bearer " + SLACK_BOT_TOKEN }, muteHttpExceptions: true
      });
      const fileInfo = JSON.parse(infoRes.getContentText() || '{}');
      if (!fileInfo.ok) { notifyApiError('Slack', 'files.info', fileId, infoRes); continue; }

      const file     = fileInfo.file;
      const fileRes  = UrlFetchApp.fetch(file.url_private_download || file.url_private, {
        headers: { "Authorization": "Bearer " + SLACK_BOT_TOKEN }, muteHttpExceptions: true
      });
      if (fileRes.getResponseCode() !== 200) { notifyApiError('Slack', 'SlackファイルDL', fileId, fileRes); continue; }

      const folder    = DriveApp.getFolderById(DRIVE_FOLDER_ID);
      const driveFile = folder.createFile(fileRes.getBlob().setName(file.name));
      driveFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      safeLinePush(lineUserId, `【${senderName}】からファイルが届きました📄\nファイル名：${file.name}\n${driveFile.getUrl()}`, LINE_ACCESS_TOKEN_STUDENT, "SlackファイルをLINE転送");
    } catch (err) {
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
          sendLineWithToken(parentId, `【${SCHOOL_NAME}】\n${name}さんが${checkinTime}に登校しました。`, LINE_ACCESS_TOKEN_PARENT);
          sheet.getRange(i + 1, COL.PARENT_CHECKIN_NOTIF + 1).setValue('通知済');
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
        sendLineWithToken(parentId, `【${SCHOOL_NAME}】\n${name}さんが${timeStr}に登校しました。`, LINE_ACCESS_TOKEN_PARENT);
        sheet.getRange(i + 1, COL.PARENT_CHECKIN_NOTIF + 1).setValue('通知済');
      }
      continue;
    }

    const promiseMin = timeToMinutes(data[i][COL.PROMISE_IN]);
    if (!isNaN(promiseMin) && nowMin - promiseMin >= 10) {
      sheet.getRange(i + 1, COL.NAME + 1).setBackground('#ffcccc');
      if (data[i][COL.STUDENT_LATE_NOTIF] !== '通知済') {
        sendLineWithToken(data[i][COL.STUDENT_LINE_ID], `【${SCHOOL_NAME}】\n${name}さん、約束から10分経ちました。自習室に来てください！`, LINE_ACCESS_TOKEN_STUDENT);
        sheet.getRange(i + 1, COL.STUDENT_LATE_NOTIF + 1).setValue('通知済');
        const promiseTime = String(data[i][COL.PROMISE_IN] instanceof Date
          ? Utilities.formatDate(data[i][COL.PROMISE_IN], 'Asia/Tokyo', 'HH:mm')
          : data[i][COL.PROMISE_IN]).trim();
        safeSlackPost(LATE_NOTIFY_CHANNEL_ID, `⚠️ ${name}さんが約束時間（${promiseTime}）から10分経過しましたが未登校です。`, "未登校Slack通知");
      }
      if (data[i][COL.PARENT_LATE_NOTIF] !== '通知済' && String(data[i][COL.PARENT_LINE_ID]).length > 10) {
        sendLineWithToken(data[i][COL.PARENT_LINE_ID], `【${SCHOOL_NAME}】\n${name}さんが約束時間から10分経ちましたが未登校です。`, LINE_ACCESS_TOKEN_PARENT);
        sheet.getRange(i + 1, COL.PARENT_LATE_NOTIF + 1).setValue('通知済');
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
          sendLineWithToken(data[i][COL.PARENT_LINE_ID], `【${SCHOOL_NAME}】\n${name}さんが${timeStr}に下校しました。`, LINE_ACCESS_TOKEN_PARENT);
          sheet.getRange(i + 1, COL.PARENT_OUT_NOTIF + 1).setValue('退校通知済');
        }
      }
    }

    const endMin = timeToMinutes(data[i][COL.PROMISE_OUT]);
    if (!data[i][COL.CHECKOUT] && !isNaN(endMin) && nowMin >= endMin - 10 && nowMin <= endMin - 5 && data[i][COL.STUDENT_OUT_NOTIF] !== '退校通知済') {
      sendLineWithToken(data[i][COL.STUDENT_LINE_ID], `【${SCHOOL_NAME}】\n${name}さん、まもなく終了時間です。今日の振り返りを記入してから帰りましょう。お疲れ様でした！`, LINE_ACCESS_TOKEN_STUDENT);
      sheet.getRange(i + 1, COL.STUDENT_OUT_NOTIF + 1).setValue('退校通知済');
    }
  }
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
  return m ? m[1] : ['日','月','火','水','木','金','土'][new Date().getDay()];
}

// ─── トリガー管理 ────────────────────────────────────────────────────

function setupTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkCheckin').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('checkCheckout').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('resetDailyFlags').timeBased().atHour(0).nearMinute(0).everyDays(1).create();
}

function cleanupTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
}
