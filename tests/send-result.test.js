// 一括送信の結果を控える処理と、その控えを使った到着監視のテスト。
//
// 押さえたいのは「控えを残せること」「控えを残せなくても送信の応答を巻き添えにしないこと」
// 「今日の控えが無ければ鳴ること」「日付の判定がJSTでずれないこと」の4点。
// どれも外部サービスに触らずに確かめられる。
//
//   node --test tests/

const fs     = require('node:fs');
const path   = require('node:path');
const test   = require('node:test');
const assert = require('node:assert');

const EXPORTED = ['saveBulkSendResult_', 'checkLessonReminderArrived', 'LESSON_SEND_RESULT_KEY'];

const PROPS_BASE = {
  BOT_USER_ID: 'UBOT00001',
  SPREADSHEET_ID: 'dummy',
  DRIVE_FOLDER_ID: 'dummy',
  SLACK_BOT_TOKEN: 'xoxb-dummy',
  ERROR_NOTIFY_CHANNEL_ID: 'C_ALERT',
};

// GASの Utilities.formatDate は指定タイムゾーンで整形する。
// ここで見たいのは日付の境界だけなので yyyy-MM-dd に絞って同じ振る舞いを作る。
function formatDate(date, tz, pattern) {
  assert.strictEqual(pattern, 'yyyy-MM-dd');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = type => parts.find(p => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function load(opts) {
  const o = opts || {};
  const store = Object.assign({}, PROPS_BASE, o.props);
  const posted = [];
  const logged = [];

  const PropertiesService = {
    getScriptProperties: () => ({
      getProperties: () => ({ ...store }),
      getProperty: k => (k in store ? store[k] : null),
      setProperty: (k, v) => {
        if (o.setPropertyThrows) throw new Error('プロパティに書けません');
        store[k] = v;
      },
      deleteProperty: k => { delete store[k]; },
      getKeys: () => Object.keys(store),
    }),
  };
  const UrlFetchApp = {
    fetch: (url, params) => {
      posted.push({ url, payload: JSON.parse(params.payload) });
      const body = o.slackBody || { ok: true };
      return {
        getResponseCode: () => (o.slackStatus === undefined ? 200 : o.slackStatus),
        getContentText: () => JSON.stringify(body),
      };
    },
  };
  const Utilities = { formatDate, getUuid: () => 'uuid-fixed' };
  const Logger = { log: m => logged.push(String(m)) };
  const RealDate = Date;
  function DateStub(...a) { return a.length ? new RealDate(...a) : new RealDate(o.now || '2026-09-14T03:07:00Z'); }
  DateStub.now = () => new RealDate(o.now || '2026-09-14T03:07:00Z').getTime();

  const src = fs.readFileSync(path.join(__dirname, '..', 'line-slack-integration.gs'), 'utf8');
  const factory = new Function(
    'PropertiesService', 'UrlFetchApp', 'Utilities', 'Logger', 'Date',
    `${src}\nreturn { ${EXPORTED.join(', ')} };`
  );
  const api = factory(PropertiesService, UrlFetchApp, Utilities, Logger, DateStub);
  return { api, store, posted, logged };
}

const RESULTS = [
  { name: '山田太郎', status: 'sent', recipient: 'student' },
  { name: '高橋美咲', status: 'failed', recipient: 'parent', error: 'ユーザーにブロックされています', code: 403 },
];

test('requestId 付きなら結果を控える', () => {
  const { api, store } = load();
  api.saveBulkSendResult_('req-1', RESULTS);

  const saved = JSON.parse(store[api.LESSON_SEND_RESULT_KEY]);
  assert.strictEqual(saved.requestId, 'req-1');
  assert.strictEqual(saved.results.length, 2);
  assert.deepStrictEqual(saved.results[1], {
    name: '高橋美咲', status: 'failed', recipient: 'parent', code: 403,
    error: 'ユーザーにブロックされています',
  });
  assert.ok(saved.savedAt, '受け取った時刻が入る');
});

test('requestId が無い呼び出しでは何も控えない', () => {
  // 送信ページからの手動送信は requestId を送ってこない。上書きして消さない。
  const { api, store } = load({ props: { LESSON_LAST_SEND_RESULT: '{"requestId":"keep"}' } });
  api.saveBulkSendResult_('', RESULTS);
  assert.strictEqual(JSON.parse(store.LESSON_LAST_SEND_RESULT).requestId, 'keep');
});

test('9KBを超えそうなら理由の文言から捨てる', () => {
  // 分類に要るのは status と code。全部落として控えが消えるほうが困る。
  const many = Array.from({ length: 200 }, (_, i) => ({
    name: `生徒${i}`, status: 'failed', recipient: 'student', code: 400,
    error: 'エラーの説明がここに長々と入る'.repeat(4),
  }));
  const { api, store } = load();
  api.saveBulkSendResult_('req-2', many);

  const saved = JSON.parse(store.LESSON_LAST_SEND_RESULT);
  assert.strictEqual(saved.results.length, 200, '件数は削らない');
  assert.ok(saved.results.every(r => r.error === undefined), '理由だけ落とす');
  assert.ok(saved.results.every(r => r.code === 400), '分類に要るものは残す');
});

test('控えを保存できなくても例外を投げない', () => {
  // ここで転ぶと、LINEを送り終えたあとの応答まで巻き添えになる。
  const { api, logged } = load({ setPropertyThrows: true });
  assert.doesNotThrow(() => api.saveBulkSendResult_('req-3', RESULTS));
  assert.ok(logged.some(m => m.includes('控えを保存できませんでした')));
});

test('今日の控えがあれば何も言わない', () => {
  const { api, posted } = load({
    now: '2026-09-14T04:30:00Z',   // JST 13:30
    props: { LESSON_LAST_SEND_RESULT: JSON.stringify({ savedAt: '2026-09-14T03:07:00Z' }) },
  });
  api.checkLessonReminderArrived();
  assert.strictEqual(posted.length, 0);
});

test('今日の控えが無ければ通知する', () => {
  const { api, posted } = load({
    now: '2026-09-14T04:30:00Z',
    props: { LESSON_LAST_SEND_RESULT: JSON.stringify({ savedAt: '2026-09-13T03:07:00Z' }) },
  });
  api.checkLessonReminderArrived();

  assert.strictEqual(posted.length, 1);
  assert.strictEqual(posted[0].payload.channel, 'C_ALERT');
  assert.ok(posted[0].payload.text.includes('届いていません'));
  assert.ok(posted[0].payload.text.includes('2026-09-13'), '最後に受け取った日を出す');
});

test('一度も受け取っていなければ通知する', () => {
  // 控えが無い状態を黙らせると、動き出す前から壊れていても気づけない。
  const { api, posted } = load({ now: '2026-09-14T04:30:00Z' });
  api.checkLessonReminderArrived();
  assert.strictEqual(posted.length, 1);
  assert.ok(posted[0].payload.text.includes('記録なし'));
});

test('控えが壊れていても通知する', () => {
  const { api, posted, logged } = load({
    now: '2026-09-14T04:30:00Z',
    props: { LESSON_LAST_SEND_RESULT: '{壊れたJSON' },
  });
  api.checkLessonReminderArrived();
  assert.strictEqual(posted.length, 1);
  assert.ok(logged.some(m => m.includes('読めませんでした')));
});

test('UTCでは前日でもJSTで今日なら黙る', () => {
  // JSTの日付で比べていないと、毎日この時間帯に誤検知する。
  const { api, posted } = load({
    now: '2026-09-14T04:30:00Z',           // JST 2026-09-14 13:30
    props: { LESSON_LAST_SEND_RESULT: JSON.stringify({ savedAt: '2026-09-13T23:30:00Z' }) },
  });                                       // JST 2026-09-14 08:30
  api.checkLessonReminderArrived();
  assert.strictEqual(posted.length, 0);
});

test('UTCでは同じ日でもJSTで昨日なら鳴る', () => {
  const { api, posted } = load({
    now: '2026-09-14T16:00:00Z',           // JST 2026-09-15 01:00
    props: { LESSON_LAST_SEND_RESULT: JSON.stringify({ savedAt: '2026-09-14T03:07:00Z' }) },
  });                                       // JST 2026-09-14 12:07
  api.checkLessonReminderArrived();
  assert.strictEqual(posted.length, 1);
  assert.ok(posted[0].payload.text.includes('2026-09-14'));
});

test('Slackが ok を返さなければログに残す', () => {
  // 応答を捨てると「通知が出ていない＝正常」の根拠に使えなくなる。
  const { api, logged } = load({
    now: '2026-09-14T04:30:00Z',
    slackStatus: 200,
    slackBody: { ok: false, error: 'channel_not_found' },
  });
  api.checkLessonReminderArrived();
  assert.ok(logged.some(m => m.includes('投稿に失敗')));
});
