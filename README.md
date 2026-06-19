# line-slack-attendance

> LINE・Slack・Gmailを連携し、入退室管理・遅刻通知・双方向メッセージ転送を自動化するGoogle Apps Scriptシステム

生徒・保護者・公式LINEとSlackをリアルタイムに双方向連携。Gmailの登下校メールを検知して入退室を自動記録し、遅刻・下校を生徒・保護者・スタッフへ即時通知します。

## 解決した課題

| 業務 | Before | After |
|---|---|---|
| LINEメッセージの確認 | 担当者が個別LINEを常時監視 | Slackに自動転送・チャンネルで一括管理 |
| 生徒への返信 | LINEアプリを開いて個別送信 | Slackから `@bot 転送` で即時返信 |
| 入退室の把握 | 目視またはメール確認 | Gmail検知で自動記録・スプレッドシートに反映 |
| 遅刻通知 | 手動で生徒・保護者に連絡 | 約束時間+10分で自動LINE通知 |
| 下校通知 | 手動送信 | 終了5分前に自動LINE通知 |

## 背景・導入経緯

塾の運営では、生徒・保護者・スタッフの連絡手段が LINE・Slack・Gmail に分散していた。担当者が3つの LINE チャンネルをそれぞれ個別に監視し、メッセージのたびに手動で確認・返信・転記していた。遅刻が発生した際の生徒・保護者への連絡も手動対応で、業務時間中に担当者がリアルタイムで張り付く必要があった。

このボトルネックを解消するため、GAS のゼロインフラ運用を活かして LINE・Slack・Gmail をすべて統合した。担当者は Slack だけ見ていれば全ての通知が届き、返信も Slack から完結する設計にしている。

## 技術スタック

![Google Apps Script](https://img.shields.io/badge/Google%20Apps%20Script-4285F4?style=flat&logo=google&logoColor=white)
![LINE](https://img.shields.io/badge/LINE-00C300?style=flat&logo=line&logoColor=white)
![Slack](https://img.shields.io/badge/Slack-4A154B?style=flat&logo=slack&logoColor=white)
![Google Sheets](https://img.shields.io/badge/Google%20Sheets-34A853?style=flat&logo=google-sheets&logoColor=white)

- **Google Apps Script** — Webアプリ・定期トリガー
- **LINE Messaging API** — 生徒・保護者・公式LINEの3チャンネル対応
- **Slack Bot API** — メッセージ投稿・ユーザーメンション・ファイル転送
- **Google Sheets** — 出席データ・LINE ID管理
- **Gmail API** — 登下校メールの自動検知

## アーキテクチャ

```
【LINE → Slack】
生徒LINE / 保護者LINE / 公式LINE
  ↓  Webhook（doPost）
GAS Webアプリ
  ↓  生徒名をキーにチャンネル名を解決
Slack 各チャンネルへ転送（テキスト / 画像 / ファイル / スタンプ）

【Slack → LINE】
Slack（@bot 転送 メッセージ）
  ↓  Event API（doPost）
GAS → LINE ID をチャンネル名から逆引き
  ↓
生徒LINE へ Push 送信

【入退室管理】
Gmail（登下校お知らせメール）
  ↓  GmailApp.search（5分おき）
スプレッドシートに入退室時刻を記録
  ↓
保護者LINE に登下校通知 / 遅刻時は生徒・保護者・Slackへ同時通知
```

## 実装上の工夫

- **3チャンネル対応**: 生徒・保護者・公式LINEを `destination` フィールドで自動判別し、それぞれのトークンで処理
- **チャンネル名ファジー検索**: LINE表示名とSlackチャンネル名の表記ゆれをチャンネル名部分一致で吸収
- **重複イベント排除**: Slack Event APIの再送リトライを `event_id` でべき等処理
- **画像・ファイル転送**: LINE→Google Drive→Slack URL共有の3ステップで両プラットフォーム間のバイナリ転送を実現
- **全設定を `PropertiesService` で管理**: チャンネルID・トークン・シート名をコードに一切書かない設計

## セットアップ

### 1. GASプロジェクトを作成

[Google Apps Script](https://script.google.com/) で新規プロジェクトを作成し、`line-slack-integration.gs` のコードを貼り付けてください。

### 2. スクリプトプロパティを設定

「プロジェクトの設定 → スクリプトプロパティ」に以下を登録します。

| プロパティ名 | 説明 |
|---|---|
| `LINE_ACCESS_TOKEN_STUDENT` | 生徒LINE Bot の Channel Access Token |
| `LINE_ACCESS_TOKEN_PARENT` | 保護者LINE Bot の Channel Access Token |
| `LINE_ACCESS_TOKEN_OFFICIAL` | 公式LINE Bot の Channel Access Token |
| `SLACK_BOT_TOKEN` | Slack Bot Token（`xoxb-...`） |
| `BOT_USER_ID` | Slack Bot のユーザーID |
| `PARENT_BOT_USER_ID` | 保護者LINE Bot の destination ID |
| `OFFICIAL_BOT_USER_ID` | 公式LINE Bot の destination ID |
| `PARENT_CHANNEL_ID` | 保護者メッセージ転送先 Slack チャンネルID |
| `OFFICIAL_LINE_CHANNEL_ID` | 公式LINE転送先 Slack チャンネルID |
| `LATE_NOTIFY_CHANNEL_ID` | 遅刻通知先 Slack チャンネルID |
| `ERROR_NOTIFY_CHANNEL_ID` | エラー通知先 Slack チャンネルID |
| `SPREADSHEET_ID` | 出席管理スプレッドシートのID |
| `DRIVE_FOLDER_ID` | 画像・ファイル保存先 Google Drive フォルダID |
| `SCHOOL_NAME` | 通知文に表示する施設名 |
| `ATTENDANCE_SHEET_NAME` | 出席管理シート名（デフォルト: `出席管理`） |
| `LINE_SHEET_NAME` | LINE ID管理シート名（デフォルト: `line`） |
| `DEFAULT_CHANNEL` | ID未登録時のデフォルト Slack チャンネル名 |
| `CHECKIN_SUBJECT_SUFFIX` | 登校メールの件名キーワード |
| `CHECKOUT_SUBJECT_SUFFIX` | 下校メールの件名キーワード |

### 3. Webアプリとしてデプロイ

「デプロイ → 新しいデプロイ → Webアプリ」でデプロイし、URLを取得します。

### 4. Webhook URLを登録

- **LINE Developers**: Messaging API の Webhook URL に GAS の WebアプリURLを設定
- **Slack**: Event Subscriptions の Request URL に同URLを設定

### 5. トリガーを設定

GASエディタから `setupTriggers()` を実行してください。

```
checkCheckin   → 5分おき（入室確認・遅刻通知）
checkCheckout  → 5分おき（退室確認・下校通知）
resetDailyFlags → 毎日 0:00（出席フラグリセット）
```

## スプレッドシート構成

### 出席管理シート

| 列 | 内容 |
|---|---|
| A | 通塾曜日 |
| B | 生徒名 |
| C | 登校予定時刻 |
| D | 登校時刻（自動入力） |
| E | 退校予定時刻 |
| F | 退校時刻（自動入力） |
| G | 欠席フラグ（`休` で対象外） |
| H〜L | 各種通知済みフラグ（自動入力） |
| M | 生徒LINE ID（自動同期） |
| N | 保護者LINE ID（自動同期） |

### LINE IDシート

| 列 | 内容 |
|---|---|
| A | 生徒LINE UID |
| C | 生徒名 |
| E | 保護者LINE UID |
| G | 対応する生徒名（保護者通知の紐付け用） |

## ライセンス

MIT
