# line-slack-attendance

> LINE・Slack・Gmailを連携し、入退室管理・遅刻通知・双方向メッセージ転送を自動化するGoogle Apps Scriptシステム

3つのLINE公式アカウント（本人用・保護者用・公式）とSlackをリアルタイムに双方向連携。Gmailの登下校メールを検知して入退室を自動記録し、遅刻・下校を本人・保護者・スタッフへ即時通知します。

2026年春から本番で動かしており、**運用の中で見つかった不具合の修正がそのまま入っています**。何が壊れてどう直したかは「運用して分かったこと」にまとめてあります。

## 解決した課題

| 業務 | Before | After |
|---|---|---|
| LINEメッセージの確認 | 担当者が個別LINEを常時監視 | Slackに自動転送・チャンネルで一括管理 |
| LINEへの返信 | LINEアプリを開いて個別送信 | Slackから `@bot 転送` で即時返信 |
| 保護者への連絡 | 別のアプリを開いて送信 | Slackから `@bot 保護者 転送` で送り分け |
| 入退室の把握 | 目視またはメール確認 | Gmail検知で自動記録・スプレッドシートに反映 |
| 遅刻通知 | 手動で本人・保護者に連絡 | 約束時間+10分で自動LINE通知 |
| 下校通知 | 手動送信 | 終了5分前に自動LINE通知 |
| 転送の失敗 | 気づかないまま届いていない | 投稿されたチャンネルに理由付きで返す |

## 背景・導入経緯

現場では、連絡手段がLINE・Slack・Gmailに分散していた。担当者が3つのLINEチャンネルをそれぞれ個別に監視し、メッセージのたびに手動で確認・返信・転記していた。遅刻が発生した際の連絡も手動対応で、業務時間中に担当者がリアルタイムで張り付く必要があった。

このボトルネックを解消するため、GASのゼロインフラ運用を活かしてLINE・Slack・Gmailをすべて統合した。担当者はSlackだけ見ていれば全ての通知が届き、返信もSlackから完結する設計にしている。

## 技術スタック

![Google Apps Script](https://img.shields.io/badge/Google%20Apps%20Script-4285F4?style=flat&logo=google&logoColor=white)
![LINE](https://img.shields.io/badge/LINE-00C300?style=flat&logo=line&logoColor=white)
![Slack](https://img.shields.io/badge/Slack-4A154B?style=flat&logo=slack&logoColor=white)
![Google Sheets](https://img.shields.io/badge/Google%20Sheets-34A853?style=flat&logo=google-sheets&logoColor=white)

- **Google Apps Script** — Webアプリ・定期トリガー・CacheService・LockService
- **LINE Messaging API** — 本人・保護者・公式の3チャンネル対応
- **Slack Events API / Web API** — メッセージ受信・投稿・ファイル転送
- **Google Sheets** — 出席データ・LINE ID管理
- **Gmail API** — 登下校メールの自動検知
- **Node.js（テスト）** — 本文の解釈まわりの純関数を手元で検証

## アーキテクチャ

```
【LINE → Slack】
本人LINE / 保護者LINE / 公式LINE
  ↓  Webhook（doPost）
GAS Webアプリ ─ 再送はイベントIDで排除
  ↓  氏名をキーにチャンネル名を解決
Slack 各チャンネルへ転送（テキスト / 画像 / ファイル / スタンプ）

【Slack → LINE】
Slack（@bot 転送 / @bot 保護者 転送 / @bot 全員 転送）
  ↓  Events API（doPost）
GAS ─ 宛先語を解析 → 絵文字とSlack記法を素のテキストに変換
  ↓  チャンネル名から lineシートを逆引き（完全一致優先・多重一致は送らない）
本人LINE / 保護者LINE へ Push 送信
  ↓  失敗したら投稿されたチャンネルに理由を返す

【入退室管理】
Gmail（登下校お知らせメール）
  ↓  GmailApp.search（5分おき）
スプレッドシートに入退室時刻を記録
  ↓
保護者LINEへ登下校通知 / 遅刻時は本人・保護者・Slackへ同時通知
```

## Slackからの転送コマンド

ボットへのメンションに続けて宛先を書きます。宛先語は**メンションの直後に単語として並んでいるものだけ**を見ます。

```
@bot 転送 明日は休みです          → 本人へ
@bot 保護者 転送 面談の件です      → 保護者へ
@bot 全員 転送 台風のため休講です  → 本人と保護者の両方へ
```

本文中に同じ語があっても宛先判定にも本文にも影響しません。

```
@bot 転送 保護者会は明日です   → 本人へ「保護者会は明日です」（本文は削られない）
@bot 保護者から連絡がありました → 転送しない（宛先の指定ではないため）
```

宛先語が読み取れなかった場合は、黙って落とさずにそのチャンネルへ理由を返します。

## 実装上の工夫

- **3チャンネル対応**: 本人・保護者・公式LINEを `destination` フィールドで自動判別し、それぞれのトークンで処理
- **重複イベントの排除**: SlackとLINEの再送を、CacheServiceに記録したイベントIDで冪等に処理
- **誤送信の防止**: チャンネル名と氏名の突き合わせは完全一致を優先し、別々の氏名に同時に一致したときは**送らずに理由を返す**
- **Slack記法の変換**: `:bow:` などのショートコード・`<https://…|ラベル>` のリンク記法・`&amp;` のエスケープを、LINEで読める素のテキストに直す
- **画像・ファイル転送**: LINE↔Google Drive↔Slack の3ステップで両プラットフォーム間のバイナリを受け渡し、一定日数で自動的に片付ける
- **全設定を `PropertiesService` で管理**: チャンネルID・トークン・シート名をコードに一切書かない設計

## 運用して分かったこと

実際に動かしている中で起きた不具合と、その対策です。**どれもロジックのバグではなく、外部サービスの挙動とGASの実行モデルの側にありました。**

**1. 排他ロックの中でスプレッドシートを触ってはいけない。**
Slackは3秒以内に応答が返らないと同じ `event_id` で再送します。「処理済みか確認する」と「処理済みとして記録する」の間に隙間があると再送が割り込み、同じ投稿が2回転送されます。そこでスクリプトロックで原子的にしたのですが、判定にイベントIDシートの読み書きを入れていたため、**今度はロックを分単位で握ってしまいました**。その間に届いた再送は30秒のロック待ちで落ち、二重送信を直したはずが今度は不達になりました。判定はCacheServiceだけで行い、ロックの保持をミリ秒に抑え、シートへの記録は監査用として転送の後・ロックの外に出しています。

**2. 「届いていない」は、たいてい「遅れている」。**
上の不具合は「転送されない」という形で報告されましたが、実際には数分遅れて届いていました。GASの実行数ページでステータスが「失敗」でない限り、不達だと決めつけないことです。同じページの実行時間の列を見ると、どこで詰まっているかが分かります。

**3. Webアプリは知られたら誰でも叩ける。**
GASのWebアプリURLは推測できませんが、漏れれば誰でも名簿を取得できます。スクリプトプロパティの合言葉（`ROSTER_TOKEN`）で `doGet`/`doPost` を保護しました。**このとき呼び出し側を同時に直す必要があります**（別リポジトリのバッチにトークンを渡し忘れ、翌朝の通知が丸ごと止まりました）。

**4. `:xxx:` を機械的に置換すると時刻が壊れる。**
Slackの絵文字はショートコードのままLINEに届くので変換が要りますが、「`:` で囲まれた文字列」を探すと `16:30:45` の `:30:` まで拾ってしまいます。Slackがイベントに載せてくる `blocks` はSlack自身がその投稿をどう解釈したかの記録なので、**そこから変換表を作り、表に載っている名前だけを置換します**。絵文字の辞書を自前で抱える必要もなくなります。

**5. 投稿を編集しても転送されない。**
Slackの編集は `message_changed` として届き、通常のメッセージとは別物です。担当者が誤字を直しても届かず、しかも編集前の内容は既にLINEに届いています。人が編集し、本文が実際に変わり、ボット宛メンションがあるときだけ「編集では転送されない」と返すようにしました。

**6. 送信に失敗したのに「通知済」を立てると、二度と送られない。**
入退室通知はフラグで冪等にしていますが、LINE送信が失敗した回にもフラグを立てていたため、次のトリガーで再送されずそのまま終わっていました。送信が成功したときだけフラグを立て、失敗はSlackに知らせます（5分おきのトリガーで鳴り続けないよう、同じ対象については1日1回に抑えています）。

**7. `conversations.list` は1000件で頭打ちになる。**
チャンネル名を引くために全チャンネルを一覧していましたが、件数が増えると目的のチャンネルが返らず、転送が黙って失敗します。投稿されたチャンネルは `conversations.info` で直接引けます。

**8. トリガーを作る関数をトリガーに登録しない。**
`setupTriggers()` を時間主導トリガーに登録すると、実行のたびにトリガーが増え、プロジェクトの上限に達してすべての定期実行が止まります。トリガー経由の呼び出しにだけイベント引数が渡ることを利用して、手動実行以外を弾いています。

## セットアップ

### 1. GASプロジェクトを作成

[Google Apps Script](https://script.google.com/) で新規プロジェクトを作成し、`line-slack-integration.gs` のコードを貼り付けてください。

### 2. スクリプトプロパティを設定

「プロジェクトの設定 → スクリプトプロパティ」に以下を登録します。

| プロパティ名 | 説明 |
|---|---|
| `LINE_ACCESS_TOKEN_STUDENT` | 本人向けLINE Bot の Channel Access Token |
| `LINE_ACCESS_TOKEN_PARENT` | 保護者向けLINE Bot の Channel Access Token |
| `LINE_ACCESS_TOKEN_OFFICIAL` | 公式LINE Bot の Channel Access Token |
| `SLACK_BOT_TOKEN` | Slack Bot Token（`xoxb-...`） |
| `BOT_USER_ID` | Slack Bot のユーザーID |
| `LEGACY_BOT_USER_IDS` | 削除済みの旧ボットのユーザーID（カンマ区切り・任意） |
| `PARENT_BOT_USER_ID` | 保護者LINE Bot の destination ID |
| `OFFICIAL_BOT_USER_ID` | 公式LINE Bot の destination ID |
| `PARENT_CHANNEL_ID` | 保護者メッセージ転送先 Slack チャンネルID |
| `OFFICIAL_LINE_CHANNEL_ID` | 公式LINE転送先 Slack チャンネルID |
| `LATE_NOTIFY_CHANNEL_ID` | 遅刻通知先 Slack チャンネルID |
| `ERROR_NOTIFY_CHANNEL_ID` | エラー通知先 Slack チャンネルID |
| `ROSTER_TOKEN` | Webアプリを守る合言葉（未設定なら認証なし） |
| `SPREADSHEET_ID` | 出席管理スプレッドシートのID |
| `DRIVE_FOLDER_ID` | 画像・ファイル保存先 Google Drive フォルダID |
| `FORWARD_FILE_RETENTION_DAYS` | 転送ファイルを残す日数（既定90） |
| `SCHOOL_NAME` | 通知文に表示する施設名 |
| `ATTENDANCE_SHEET_NAME` | 出席管理シート名（既定: `出席管理`） |
| `LINE_SHEET_NAME` | LINE ID管理シート名（既定: `line`） |
| `DEFAULT_CHANNEL` | ID未登録時のデフォルト Slack チャンネル名 |
| `CHECKIN_SUBJECT_SUFFIX` | 登校メールの件名キーワード |
| `CHECKOUT_SUBJECT_SUFFIX` | 下校メールの件名キーワード |

**`LEGACY_BOT_USER_IDS` について**: ボットを作り直すと、削除済みの旧ボットが同じ表示名でメンション候補に残ることがあります。担当者が旧ボット宛にメンションすると転送されないので、旧IDも受け付けられるようにしています。

### 3. Webアプリとしてデプロイ

「デプロイ → 新しいデプロイ → Webアプリ」でデプロイし、URLを取得します。

### 4. Webhook URLを登録

- **LINE Developers**: Messaging API の Webhook URL に GAS の WebアプリURLを設定
- **Slack**: Event Subscriptions の Request URL に同URLを設定

Slackの `message.channels` / `message.groups` などの購読は、使うチャンネル種別に合わせて有効にしてください。

### 5. トリガーを設定

GASエディタから `setupTriggers()` を**手動で**実行してください（トリガーとして登録してはいけません。理由は「運用して分かったこと」の8を参照）。

```
checkCheckin    → 5分おき（入室確認・遅刻通知）
checkCheckout   → 5分おき（退室確認・下校通知）
resetDailyFlags → 毎日 0:00（フラグのリセット・転送ファイルの片付け）
```

## テスト

本文の解釈にあたる部分（宛先の判定・絵文字の変換・Slack記法の展開・氏名の突き合わせ）は外部サービスに触らない純関数なので、手元で検証できます。依存パッケージは不要です（Node.js 18以降）。

```bash
node --test tests/parsing.test.js
```

## スプレッドシート構成

### 出席管理シート

| 列 | 内容 |
|---|---|
| A | 通塾曜日 |
| B | 氏名 |
| C | 登校予定時刻 |
| D | 登校時刻（自動入力） |
| E | 退校予定時刻 |
| F | 退校時刻（自動入力） |
| G | 欠席フラグ（`休` で対象外） |
| H〜L | 各種通知済みフラグ（自動入力） |
| M | 本人LINE ID（自動同期） |
| N | 保護者LINE ID（自動同期） |

### LINE IDシート

| 列 | 内容 |
|---|---|
| A | 本人LINE UID |
| C | 氏名 |
| E | 保護者LINE UID |
| G | 対応する氏名（保護者通知の紐付け用） |
| I | 公式LINE UID（自動登録） |
| J | 公式LINEの表示名（自動登録） |

### イベントIDシート

処理済みイベントの監査ログ。直近500件を残して自動的に切り詰めます。転送の可否はこのシートではなくCacheServiceで判定するので、シートが遅くても転送は止まりません。

## ライセンス

MIT
