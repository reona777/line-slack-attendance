// Slack本文の解釈まわりのテスト。
//
// GAS本体は実行できないが、宛先の判定・絵文字の変換・Slack記法の展開・
// 氏名の突き合わせは外部サービスに触らない純関数なので、ここだけは手元で検証できる。
// 依存パッケージなしで動く（Node.js 18以降）。
//
//   node --test tests/

const fs     = require('node:fs');
const path   = require('node:path');
const test   = require('node:test');
const assert = require('node:assert');

const PROPS = {
  BOT_USER_ID: 'UBOT00001',
  LEGACY_BOT_USER_IDS: 'UOLD00001, UOLD00002',
  SPREADSHEET_ID: 'dummy',
  DRIVE_FOLDER_ID: 'dummy',
};

const EXPORTED = [
  'parseSlackForwardCommand_',
  'findMentionedBotId_',
  'isForwardKeywordBoundary_',
  'codePointsToChar_',
  'buildSlackEmojiMap_',
  'replaceSlackEmoji_',
  'unescapeSlackText_',
  'toLineText_',
  'lookupLineIds_',
];

// GASのグローバルだけ差し替えてスクリプトを読み込む。
// vm.runInContext ではなく new Function を使う。別コンテキストで作られた配列は
// プロトタイプが異なり、deepStrictEqual が「構造は同じだが同一ではない」で落ちるため。
function loadScript() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'line-slack-integration.gs'), 'utf8');
  const factory = new Function(
    'PropertiesService', 'Logger',
    `${src}\nreturn { ${EXPORTED.join(', ')} };`
  );
  return factory(
    {
      getScriptProperties: () => ({
        getProperties: () => ({ ...PROPS }),
        getProperty: key => (key in PROPS ? PROPS[key] : null),
        setProperty: () => {},
        deleteProperty: () => {},
        getKeys: () => [],
      }),
    },
    { log: () => {} }
  );
}

const {
  parseSlackForwardCommand_,
  findMentionedBotId_,
  codePointsToChar_,
  buildSlackEmojiMap_,
  replaceSlackEmoji_,
  unescapeSlackText_,
  toLineText_,
  lookupLineIds_,
} = loadScript();

const mention = '<@UBOT00001>';

test('宛先語がなければ転送しない', () => {
  assert.strictEqual(parseSlackForwardCommand_(`${mention} おはようございます`), null);
});

test('メンションが無ければ転送しない', () => {
  assert.strictEqual(parseSlackForwardCommand_('転送 おはようございます'), null);
});

test('「転送」で生徒宛になる', () => {
  const cmd = parseSlackForwardCommand_(`${mention} 転送 明日は休みです`);
  assert.deepStrictEqual(
    { s: cmd.isStudent, p: cmd.isParent, b: cmd.isBoth, body: cmd.body },
    { s: true, p: false, b: false, body: '明日は休みです' }
  );
});

test('「保護者」で保護者宛になる', () => {
  const cmd = parseSlackForwardCommand_(`${mention} 保護者 転送 面談の件です`);
  assert.strictEqual(cmd.isParent, true);
  assert.strictEqual(cmd.body, '面談の件です');
});

test('「全員」は保護者指定より優先される', () => {
  const cmd = parseSlackForwardCommand_(`${mention} 保護者 全員 転送 連絡です`);
  assert.strictEqual(cmd.isBoth, true);
  assert.strictEqual(cmd.isParent, false);
});

test('本文の先頭に宛先語と同じ語があっても本文は削られない', () => {
  // 「転送」のあとの「保護者会」は本文。indexOf/replace で書くとここが壊れる
  const cmd = parseSlackForwardCommand_(`${mention} 転送 保護者会は明日です`);
  assert.strictEqual(cmd.isStudent, true);
  assert.strictEqual(cmd.body, '保護者会は明日です');
});

test('宛先語で始まっていても単語として区切れていなければ転送しない', () => {
  assert.strictEqual(parseSlackForwardCommand_(`${mention} 保護者から連絡がありました`), null);
});

test('メンションは <@ID|name> 形式でも読める', () => {
  assert.strictEqual(findMentionedBotId_('<@UBOT00001|bot> 転送 x'), 'UBOT00001');
});

test('削除済みの旧ボット宛でも転送を受け付ける', () => {
  assert.strictEqual(findMentionedBotId_('<@UOLD00002> 転送 x'), 'UOLD00002');
  assert.ok(parseSlackForwardCommand_('<@UOLD00002> 転送 本文'));
});

test('関係ないユーザー宛のメンションは無視する', () => {
  assert.strictEqual(findMentionedBotId_('<@UZZZ99999> 転送 x'), null);
});

test('絵文字コードを文字に変換する', () => {
  assert.strictEqual(codePointsToChar_('1f647-200d-2642-fe0f'), '🙇‍♂️');
  assert.strictEqual(codePointsToChar_('not-hex'), '');
});

test('blocksから絵文字の変換表を作る', () => {
  const blocks = [{
    type: 'rich_text',
    elements: [{
      type: 'rich_text_section',
      elements: [
        { type: 'emoji', name: 'bow', unicode: '1f647' },
        { type: 'emoji', name: 'company_logo' },          // カスタム絵文字（unicodeなし）
      ],
    }],
  }];
  assert.deepStrictEqual({ ...buildSlackEmojiMap_(blocks) }, { bow: '🙇', company_logo: '' });
});

test('ショートコードを絵文字に置き換える', () => {
  const map = buildSlackEmojiMap_([
    { type: 'rich_text', elements: [{ type: 'emoji', name: 'bow', unicode: '1f647' }] },
  ]);
  assert.strictEqual(replaceSlackEmoji_('よろしく:bow:', map), 'よろしく🙇');
});

test('変換表に無い :xxx: は触らない（時刻表記を壊さない）', () => {
  const map = buildSlackEmojiMap_([
    { type: 'rich_text', elements: [{ type: 'emoji', name: 'bow', unicode: '1f647' }] },
  ]);
  assert.strictEqual(replaceSlackEmoji_('16:30:45 集合:bow:', map), '16:30:45 集合🙇');
});

test('URLに続く絵文字も取りこぼさない', () => {
  const map = buildSlackEmojiMap_([
    { type: 'rich_text', elements: [{ type: 'emoji', name: 'pray', unicode: '1f64f' }] },
  ]);
  assert.strictEqual(
    replaceSlackEmoji_('https://example.com です:pray:', map),
    'https://example.com です🙏'
  );
});

test('リンク記法の山括弧を外す', () => {
  assert.strictEqual(unescapeSlackText_('<https://example.com>'), 'https://example.com');
});

test('ラベル付きリンクはラベルとURLの両方を残す', () => {
  assert.strictEqual(
    unescapeSlackText_('<https://example.com|申込ページ>'),
    '申込ページ https://example.com'
  );
});

test('Slackが切り詰めただけのラベルならURLだけにする', () => {
  assert.strictEqual(
    unescapeSlackText_('<https://example.com/very/long/path|example.com/very…>'),
    'https://example.com/very/long/path'
  );
});

test('チャンネル参照とメンション記法をLINE向けに直す', () => {
  assert.strictEqual(unescapeSlackText_('<!channel> <#C123|general> です'), ' #general です');
});

test('エスケープを戻す', () => {
  assert.strictEqual(unescapeSlackText_('A&amp;B'), 'A&B');
});

test('本文に書かれたエスケープ済みの山括弧はリンクにしない', () => {
  // 先にデコードすると &lt;https://…&gt; がリンク記法として解釈されてしまう
  assert.strictEqual(unescapeSlackText_('&lt;https://example.com&gt;'), '<https://example.com>');
});

test('絵文字変換とSlack記法の展開をまとめて行う', () => {
  const blocks = [{ type: 'rich_text', elements: [{ type: 'emoji', name: 'bow', unicode: '1f647' }] }];
  assert.strictEqual(
    toLineText_('<https://example.com> よろしく:bow: A&amp;B', blocks),
    'https://example.com よろしく🙇 A&B'
  );
});

// lookupLineIds_(values, channelName, nameCol, idCol)
// 列は lineシート準拠: 0=生徒UID, 2=生徒名, 4=保護者UID, 6=対応生徒名
const rows = [
  ['uid', 'lineName', 'name', '', 'parentUid', '', 'parentStudent'],
  ['U_YAMADA', '', '山田', '', 'P_YAMADA', '', '山田'],
  ['U_YAMADATARO', '', '山田太郎', '', 'P_YAMADATARO', '', '山田太郎'],
];

test('完全一致を部分一致より優先する', () => {
  const hit = lookupLineIds_(rows, '山田', 2, 0);
  assert.deepStrictEqual(hit.ids, ['U_YAMADA']);
});

test('完全一致が無ければ部分一致に落とす', () => {
  const single = [rows[0], ['U_SATO', '', '佐藤', '', 'P_SATO', '', '佐藤']];
  const hit = lookupLineIds_(single, 'line-佐藤', 2, 0);
  assert.deepStrictEqual(hit.ids, ['U_SATO']);
});

test('包含関係にある氏名にまたがる部分一致は送らない', () => {
  // 「line-山田太郎」は「山田」にも「山田太郎」にも部分一致する。
  // どちらか一方を選ぶと他人に届きうるので送らない。
  const hit = lookupLineIds_(rows, 'line-山田太郎', 2, 0);
  assert.deepStrictEqual(hit.ids, []);
  assert.deepStrictEqual(hit.conflict.sort(), ['山田', '山田太郎']);
});

test('別々の氏名が同時に一致したら送らずconflictを返す', () => {
  // 「山田」と「山田太郎」の両方を含むチャンネル名
  const hit = lookupLineIds_(rows, '山田と山田太郎の枠', 2, 0);
  assert.deepStrictEqual(hit.ids, []);
  assert.deepStrictEqual(hit.conflict.sort(), ['山田', '山田太郎']);
});

test('同じ氏名が複数行あってもUIDが同じなら1件にまとめて送る', () => {
  const dup = [
    rows[0],
    ['U_SAME', '', '田中', '', '', '', ''],
    ['U_SAME', '', '田中 ', '', '', '', ''],
  ];
  const hit = lookupLineIds_(dup, '田中', 2, 0);
  assert.deepStrictEqual(hit.ids, ['U_SAME']);
  assert.deepStrictEqual(hit.conflict, []);
});

test('一致が無ければ空で返す', () => {
  const hit = lookupLineIds_(rows, '該当なし', 2, 0);
  assert.deepStrictEqual(hit.ids, []);
  assert.strictEqual(hit.name, '');
});

test('保護者側の列でも同じように引ける', () => {
  const hit = lookupLineIds_(rows, '山田', 6, 4);
  assert.deepStrictEqual(hit.ids, ['P_YAMADA']);
});
