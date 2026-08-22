/**
 * 【死活監視】中継（Vercel）→ GAS の経路が生きているかを一周させて確かめる。
 *
 * なぜ要るか:
 * 失敗通知は「中継が動いて、転送に失敗した」ときにしか出ない。中継そのものが落ちた・
 * デプロイが壊れた場合は誰にも何も飛ばない。LINEは200を受け取れなければ再送してくれるので
 * すぐ不達にはならないが、「黙って遅れている」ことに気づけないまま時間が過ぎる。
 *
 * 仕組み:
 * 時限トリガーが中継へ目印付きの本文をPOSTし、中継がGASへ転送し、doPost がその目印を見て
 * 到達時刻を記録する。次の周回で記録が古ければ エラー通知チャンネルへ知らせる。
 * 監視する側（GASのトリガー）と監視される側（中継）が別事業者なので、中継が落ちても鳴る。
 *
 * 限界:
 * トリガー自体が消えると黙る。ここは外部の死活監視サービスで二重にするしかない。
 */

const CANARY_INTERVAL_MINUTES  = 30;   // トリガーの間隔（everyMinutes は 1/5/10/15/30 のみ）
const CANARY_STALE_MINUTES     = 65;   // これを超えて届かなければ異常（2周ぶんは見送る）
const CANARY_REALERT_HOURS     = 3;    // 直らない間、鳴り続けないようにする間隔
const CANARY_LAST_SEEN_KEY     = 'CANARY_LAST_SEEN';
const CANARY_FIRST_SENT_KEY    = 'CANARY_FIRST_SENT';
const CANARY_ALERTED_AT_KEY    = 'CANARY_ALERTED_AT';
const CANARY_TOKEN_KEY         = 'CANARY_TOKEN';
const CANARY_HEARTBEAT_KEY     = 'HEARTBEAT_URL';
const CANARY_HB_ALERTED_KEY    = 'CANARY_HEARTBEAT_ALERTED_AT';

/** 中継のURL。スクリプトプロパティ RELAY_URL に入れる（未設定なら死活監視は動かない）。 */
function canaryRelayUrl_() {
  return PropertiesService.getScriptProperties().getProperty('RELAY_URL');
}

/**
 * カナリアの合言葉。無ければ自動生成して保存する。
 * 送る側も受ける側も同じGASなので、人間が知る必要はない。
 * 合言葉が無いと、外からニセのカナリアを投げるだけで警報を止められてしまう。
 */
function ensureCanaryToken_(props) {
  let token = props.getProperty(CANARY_TOKEN_KEY);
  if (!token) {
    token = 'canary_' + Utilities.getUuid();
    props.setProperty(CANARY_TOKEN_KEY, token);
  }
  return token;
}

/**
 * 記録の鮮度から状態を決める。副作用を持たせず、ここだけで判定できるようにしておく。
 * bootstrap … 投げたばかりで、まだ戻りを待っている段階（異常ではない）
 * ok        … 十分新しい
 * recovered … 直前まで鳴っていたが戻った
 * stale     … 一度は届いていたのに途絶えた。鳴らすべき
 * never     … 一度も一周できていないまま時間が過ぎた。鳴らすべき
 * suppressed… 異常だが、直近で鳴らしたので今回は黙る
 */
function evaluateCanary_(lastSeen, alertedAt, now, firstSent) {
  const staleMs = CANARY_STALE_MINUTES * 60 * 1000;
  const muted   = alertedAt && now - alertedAt < CANARY_REALERT_HOURS * 60 * 60 * 1000;
  if (!lastSeen) {
    // 一度も戻ってきていない。投げた直後なら待つが、しきい値を過ぎたら異常として扱う。
    // ここを黙らせ続けると「中継は200を返すのにGASへ届かない」状態に永遠に気づけない。
    // 監視が死んでいることに気づけないのが、監視が無いことより悪い。
    if (!firstSent || now - firstSent <= staleMs) return 'bootstrap';
    return muted ? 'suppressed' : 'never';
  }
  if (now - lastSeen <= staleMs) return alertedAt ? 'recovered' : 'ok';
  return muted ? 'suppressed' : 'stale';
}

/** 通知先は ERROR_NOTIFY_CHANNEL_ID。鳴らした時刻を残して、直らない間の連打を防ぐ。 */
function canaryAlertOnce_(props, now, text) {
  const alertedAt = Number(props.getProperty(CANARY_ALERTED_AT_KEY)) || 0;
  if (alertedAt && now - alertedAt < CANARY_REALERT_HOURS * 60 * 60 * 1000) return false;
  props.setProperty(CANARY_ALERTED_AT_KEY, String(now));
  safeSlackPost(ERROR_NOTIFY_CHANNEL_ID, text, '死活監視');
  return true;
}

function canaryWhen_(ms) {
  if (!ms) return '記録なし';
  return Utilities.formatDate(new Date(ms), 'Asia/Tokyo', 'MM/dd HH:mm');
}

/** 中継へカナリアを投げる。ここで弾かれたら中継が応答していないということ。 */
function sendCanary_(props, now) {
  const token = ensureCanaryToken_(props);
  // 「いつから投げているか」が無いと、一度も戻ってこない状態を異常と判定できない
  if (!props.getProperty(CANARY_FIRST_SENT_KEY)) props.setProperty(CANARY_FIRST_SENT_KEY, String(now));
  try {
    const res = UrlFetchApp.fetch(canaryRelayUrl_(), {
      method: 'post',
      contentType: 'application/json; charset=utf-8',
      payload: JSON.stringify({ canary: token, sentAt: now }),
      muteHttpExceptions: true,
      followRedirects: false,
    });
    const code = res.getResponseCode();
    if (code < 200 || code >= 400) {
      canaryAlertOnce_(props, now,
        ':rotating_light: LINE中継の死活監視：中継が応答しません\n' +
        'HTTP：' + code + '\n' +
        'LINEからSlackへの転送が止まっている可能性があります。');
      return false;
    }
    return true;
  } catch (err) {
    canaryAlertOnce_(props, now,
      ':rotating_light: LINE中継の死活監視：中継に接続できません\n' +
      'エラー：' + err + '\n' +
      'LINEからSlackへの転送が止まっている可能性があります。');
    return false;
  }
}

/**
 * 30分ごとに走る本体。前回のカナリアが戻ってきたかを見てから、次のカナリアを投げる。
 * 判定を先にやるのは、投げた直後に判定すると自分の投げた分で必ず新しくなってしまうため。
 */
function canaryTick() {
  const props     = PropertiesService.getScriptProperties();
  const now       = Date.now();
  const lastSeen  = Number(props.getProperty(CANARY_LAST_SEEN_KEY)) || 0;
  const alertedAt = Number(props.getProperty(CANARY_ALERTED_AT_KEY)) || 0;
  const firstSent = Number(props.getProperty(CANARY_FIRST_SENT_KEY)) || 0;
  if (!canaryRelayUrl_()) {
    Logger.log('死活監視: RELAY_URL が未設定なので何もしません');
    return 'disabled';
  }
  const state     = evaluateCanary_(lastSeen, alertedAt, now, firstSent);
  Logger.log('死活監視: ' + state + '（最後の到達 ' + canaryWhen_(lastSeen) + '）');

  if (state === 'stale') {
    canaryAlertOnce_(props, now,
      ':rotating_light: LINE中継の死活監視：経路が途絶えています\n' +
      '最後に一周できたのは ' + canaryWhen_(lastSeen) + ' です。\n' +
      'LINEからSlackへの転送が止まっている可能性があります。');
  } else if (state === 'never') {
    canaryAlertOnce_(props, now,
      ':rotating_light: LINE中継の死活監視：一度も一周できていません\n' +
      '最初に投げたのは ' + canaryWhen_(firstSent) + ' です。\n' +
      '中継は応答しているのにGASまで届いていません。デプロイと合言葉を確認してください。');
  } else if (state === 'recovered') {
    props.deleteProperty(CANARY_ALERTED_AT_KEY);
    safeSlackPost(ERROR_NOTIFY_CHANNEL_ID,
      ':white_check_mark: LINE中継の死活監視：復旧しました（最後の到達 ' + canaryWhen_(lastSeen) + '）',
      '死活監視');
  }

  // 一周できたときだけ外へ打つ。壊れているときに打つと、外側が異常に気づけなくなる。
  if (state === 'ok' || state === 'recovered') pingHeartbeat_(props);

  sendCanary_(props, now);
  return state;
}

/**
 * 外部の死活監視サービスへ「生きている」と伝える（デッドマンスイッチ）。
 *
 * ここまでの監視はすべてGASのトリガーが動いていることが前提で、
 * トリガー自体が消えると丸ごと黙る。外側から見て「打たれなくなったこと」で
 * 気づけるようにするのがこれ。一周できたときだけ打つので、経路が壊れても止まる。
 *
 * URLは HEARTBEAT_URL プロパティに入れる（未設定なら何もしない）。
 * コードに書かないのは、URLを知られると「生きている」と偽装できてしまうため。
 */
function pingHeartbeat_(props) {
  const url = props.getProperty(CANARY_HEARTBEAT_KEY);
  if (!url) return false;
  try {
    const res = UrlFetchApp.fetch(url, { method: 'get', muteHttpExceptions: true, followRedirects: false });
    const code = res.getResponseCode();
    if (code < 200 || code >= 300) {
      // muteHttpExceptions で例外が出ないので、ここを見ないと打ち間違えたURLが成功扱いになる。
      // 外部サービスは一度もpingが来ていないチェックを異常とは見なさないので、両側とも黙る。
      heartbeatAlertOnce_(props, 'HTTP：' + code);
      return false;
    }
    props.deleteProperty(CANARY_HB_ALERTED_KEY);
    return true;
  } catch (err) {
    // 外部サービスが落ちていても、こちらの監視は止めない
    heartbeatAlertOnce_(props, 'エラー：' + err);
    return false;
  }
}

/**
 * 外部へpingが届かないことを知らせる。
 *
 * 抑制キーを canaryAlertOnce_ と分けているのは、共有すると次の周回で recovered と
 * 誤判定され、「復旧しました」と失敗通知が30分おきに交互に出続けるため。
 */
function heartbeatAlertOnce_(props, detail) {
  Logger.log('死活監視: 外部への通知に失敗 ' + detail);
  const now  = Date.now();
  const last = Number(props.getProperty(CANARY_HB_ALERTED_KEY)) || 0;
  if (last && now - last < CANARY_REALERT_HOURS * 60 * 60 * 1000) return false;
  props.setProperty(CANARY_HB_ALERTED_KEY, String(now));
  safeSlackPost(ERROR_NOTIFY_CHANNEL_ID,
    ':warning: LINE中継の死活監視：外部の見張りへ ping を届けられません\n' +
    detail + '\n' +
    'LINEからSlackへの転送そのものは動いています。外部側のURLと設定を確認してください。',
    '死活監視');
  return true;
}

/** doPost から呼ぶ。合言葉が合ったときだけ到達時刻を記録する。 */
function recordCanary_(token) {
  const props    = PropertiesService.getScriptProperties();
  const expected = props.getProperty(CANARY_TOKEN_KEY);
  if (!expected || token !== expected) {
    // 外から投げられたニセのカナリアで警報を止められないようにする。鳴らすと今度は
    // これ自体が嫌がらせの経路になるので、ログに残すだけにする。
    Logger.log('死活監視: 合言葉の合わないカナリアを無視しました');
    return false;
  }
  props.setProperty(CANARY_LAST_SEEN_KEY, String(Date.now()));
  return true;
}

/**
 * トリガーを登録する。エディタから手動でだけ実行する。
 * これ自体をトリガーに登録しないこと（実行のたびにトリガーが増える）。
 */
function installCanaryTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'canaryTick'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('canaryTick').timeBased().everyMinutes(CANARY_INTERVAL_MINUTES).create();
  Logger.log('canaryTick を ' + CANARY_INTERVAL_MINUTES + '分ごとに登録しました');
}
