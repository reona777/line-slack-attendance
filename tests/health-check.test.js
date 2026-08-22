// 死活監視のテスト。
//
// 判定は副作用のない純関数に切り出してあるので、GASを動かさずに検証できる。
// 押さえたいのは「途絶えたら鳴る」「鳴り続けない」「戻ったら復旧が出る」
// 「一度も一周できていない状態でも鳴る」「外部へpingが届かないときに黙らない」の5点。
//
//   node --test tests/

const fs     = require('node:fs');
const path   = require('node:path');
const test   = require('node:test');
const assert = require('node:assert');

const EXPORTED = [
  'evaluateCanary_', 'canaryTick', 'recordCanary_', 'pingHeartbeat_', 'heartbeatAlertOnce_',
];

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const RELAY = 'https://relay.example.test/api/line';
const HB    = 'https://hc.example.test/ping/abc';

// GASのグローバルだけ差し替えてスクリプトを読み込む。
// 時刻を固定するため Date.now だけ差し替え、new Date(ms) は本物を使う。
function load(opts) {
  const o = opts || {};
  const store = Object.assign({ RELAY_URL: RELAY }, o.props);
  const posted = [];
  const fetched = [];
  const now = o.now || 1000 * HOUR;

  const PropertiesService = {
    getScriptProperties: () => ({
      getProperty: k => (k in store ? store[k] : null),
      setProperty: (k, v) => { store[k] = v; },
      deleteProperty: k => { delete store[k]; },
    }),
  };
  const UrlFetchApp = {
    fetch: (url, params) => {
      fetched.push({ url, method: params.method });
      if (o.throwsFor && o.throwsFor(url)) throw new Error('接続できません');
      const per = o.statusFor ? o.statusFor(url) : undefined;
      return { getResponseCode: () => (per === undefined ? 200 : per) };
    },
  };
  const Utilities = { getUuid: () => 'uuid-fixed', formatDate: () => 'MM/dd HH:mm' };
  const Logger = { log: () => {} };
  const safeSlackPost = (ch, text) => { posted.push({ ch, text }); };
  const RealDate = Date;
  function DateStub(...a) { return new RealDate(...a); }
  DateStub.now = () => now;

  const src = fs.readFileSync(path.join(__dirname, '..', 'health-check.gs'), 'utf8');
  const factory = new Function(
    'PropertiesService', 'UrlFetchApp', 'Utilities', 'Logger', 'safeSlackPost',
    'ERROR_NOTIFY_CHANNEL_ID', 'Date',
    src + String.fromCharCode(10) + 'return { ' + EXPORTED.join(', ') + ' };'
  );
  const api = factory(PropertiesService, UrlFetchApp, Utilities, Logger, safeSlackPost,
                      'C_ALERT', DateStub);
  return { api, store, posted, fetched, now };
}

test('新しければ ok、しきい値を越えたら stale', () => {
  const e = load().api.evaluateCanary_;
  const now = 1000 * HOUR;
  assert.strictEqual(e(now - 30 * MIN, 0, now), 'ok');
  assert.strictEqual(e(now - 65 * MIN, 0, now), 'ok');
  assert.strictEqual(e(now - 66 * MIN, 0, now), 'stale');
});

test('直らない間は鳴り続けない', () => {
  const e = load().api.evaluateCanary_;
  const now = 1000 * HOUR;
  assert.strictEqual(e(now - 3 * HOUR, now - 1 * HOUR, now), 'suppressed');
  assert.strictEqual(e(now - 5 * HOUR, now - 4 * HOUR, now), 'stale');
});

test('戻ったら復旧が出る', () => {
  const e = load().api.evaluateCanary_;
  const now = 1000 * HOUR;
  assert.strictEqual(e(now - 10 * MIN, now - 1 * HOUR, now), 'recovered');
});

test('一度も一周できていない状態が続いたら鳴る', () => {
  // ここを黙らせ続けると、監視そのものが死んでいても気づけない。
  const e = load().api.evaluateCanary_;
  const now = 1000 * HOUR;
  assert.strictEqual(e(0, 0, now, now - 5 * MIN), 'bootstrap');
  assert.strictEqual(e(0, 0, now, now - 3 * HOUR), 'never');
});

test('合言葉の合わないカナリアでは記録しない', () => {
  const env = load({ props: { CANARY_TOKEN: 'canary_x' } });
  assert.strictEqual(env.api.recordCanary_('canary_y'), false);
  assert.strictEqual(env.store.CANARY_LAST_SEEN, undefined);
  assert.strictEqual(env.api.recordCanary_('canary_x'), true);
});

test('ハートビートは一周できたときだけ打つ', () => {
  const now = 1000 * HOUR;
  const beats = env => env.fetched.filter(f => f.url === HB).length;
  const base = extra => load({ now, props: Object.assign(
    { CANARY_TOKEN: 'canary_x', HEARTBEAT_URL: HB }, extra) });

  let env = base({ CANARY_LAST_SEEN: String(now - 10 * MIN) });
  env.api.canaryTick();
  assert.strictEqual(beats(env), 1);

  env = base({ CANARY_LAST_SEEN: String(now - 3 * HOUR) });
  env.api.canaryTick();
  assert.strictEqual(beats(env), 0, '壊れているときに打つと外側が異常に気づけなくなる');
});

test('外部へpingが届かないときに黙らない', () => {
  // muteHttpExceptions を付けているので、URLを打ち間違えても例外は出ず成功扱いになる。
  // 外部サービスも未pingのチェックを異常とは見なさないので、放っておくと両側とも黙る。
  const now = 1000 * HOUR;
  const env = load({ now, statusFor: u => (u === HB ? 404 : undefined),
    props: { CANARY_TOKEN: 'canary_x', HEARTBEAT_URL: HB, CANARY_LAST_SEEN: String(now - 10 * MIN) } });
  env.api.canaryTick();
  assert.strictEqual(env.posted.length, 1);
  assert.ok(env.posted[0].text.includes('404'));
});

test('ハートビートの抑制キーはカナリアと分ける', () => {
  // 共有すると次の周回で recovered と誤判定され、復旧と失敗が交互に出続ける。
  const now  = 1000 * HOUR;
  const down = { statusFor: u => (u === HB ? 500 : undefined) };
  const e1 = load(Object.assign({ now, props: {
    CANARY_TOKEN: 'canary_x', HEARTBEAT_URL: HB, CANARY_LAST_SEEN: String(now - 10 * MIN) } }, down));
  e1.api.canaryTick();
  assert.strictEqual(e1.posted.length, 1);
  assert.strictEqual(e1.store.CANARY_ALERTED_AT, undefined);

  const later = now + 30 * MIN;
  const e2 = load(Object.assign({ now: later,
    props: Object.assign({}, e1.store, { CANARY_LAST_SEEN: String(later - 2000) }) }, down));
  e2.api.canaryTick();
  assert.strictEqual(e2.posted.filter(p => p.text.includes('復旧')).length, 0);
  assert.strictEqual(e2.posted.length, 0);
});

test('RELAY_URL が未設定なら何もしない', () => {
  const env = load({ props: { RELAY_URL: undefined } });
  delete env.store.RELAY_URL;
  assert.strictEqual(env.api.canaryTick(), 'disabled');
  assert.strictEqual(env.fetched.length, 0);
});
