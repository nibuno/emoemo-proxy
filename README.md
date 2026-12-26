# emoemo-proxy

[emoemo](https://github.com/nibuno/emoemo) の「おまかせ」と操作計測を受け付ける Cloudflare Worker。

「おまかせ」は Workers AI で文字色とフォントを選び、操作計測は Workers Analytics Engine にイベントを書き込む。

## 構成

```
ブラウザ (github.io)
  ↓ POST /suggest { text }
Workers (ここ)
  ↓ env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", ...)
Workers AI
  ↓ { colorIndex, fontIndex, reason }
ブラウザ
```

毎日 01:17 UTC（日本時間 10:17）に Cron が前日までの計測値を UTC の日付ごとに集計し、D1 の `emoemo-analytics`（バインディング `DB`）に保存する。

- `daily_events` には Analytics Engine の `emoemo_events` から、サンプリングの重みを足した件数を保存する。[イベントの列定義](https://github.com/nibuno/emoemo/blob/main/docs/event-analytics.md)の `blob1` は `event` に対応する。
- `daily_visits` には Web Analytics から取得した `nibuno.github.io/emoemo/` 以下の訪問数とページビューを保存する。
- `rollup_status` には `events` と `visits` それぞれの集計済み最終日（`through_day`）と成功時刻（`succeeded_at`）を記録する。

## 前提

- Cloudflare アカウント（無料プランで OK、クレカ登録不要）
- Node.js（テストには Node.js 24 を使用）

## セットアップ & デプロイ

初回は Workers Analytics Engine と対象サイトの Web Analytics を有効にし、対象アカウントの `Account Analytics Read` 権限だけを持つ API トークンを作成する。アカウント ID とトークンは `secret put` のプロンプトに入力する。

```sh
npm ci
npx wrangler login          # ブラウザが開いて "Allow" を押す
npx wrangler d1 create emoemo-analytics
# 表示された ID を wrangler.toml の database_id に記入してから続ける
npx wrangler d1 migrations apply emoemo-analytics --remote
npx wrangler secret put CF_ACCOUNT_ID
npx wrangler secret put CF_ANALYTICS_READ_TOKEN
npx wrangler deploy         # 初回のみ Workers AI の規約同意を求められたら OK する
```

デプロイ成功時に `https://emoemo-proxy.<your-subdomain>.workers.dev` のような URL が表示される。これを emoemo 側の `.env.production`（またはローカルなら `.env.local`）の `VITE_AUTO_STYLE_ENDPOINT` に設定する。

```
VITE_AUTO_STYLE_ENDPOINT=https://emoemo-proxy.xxx.workers.dev
```

## 日次集計の確認と復旧

Cron の実行履歴と D1 の進捗を確認する。実行後に両方の `through_day` が UTC の前日になっていれば、集計行がない日も取り込みは完了している。API が行を返した日だけ入れ替えるため、空の応答で過去の集計は消えない。

```sh
npx wrangler d1 execute emoemo-analytics --remote --command "SELECT * FROM rollup_status"
```

片方が失敗しても、成功した側の集計は残る。進捗が止まったらトークンの権限や Cron の設定を確認する。復旧後は次回の Cron が自動で未集計分を取り込む。

通常は直近7日を再集計し、停止が長いときは前回の集計済み最終日の翌日までさかのぼる。初回と復旧時は最大85日分で、訪問数とページビューは Web Analytics の保持期間に丸1日収まる日だけが対象となる。この範囲を過ぎた未集計分は復旧できない。

## ローカル開発

```sh
npm run dev  # wrangler dev が立ち上がる
```

`npm test` で操作計測と日次集計をテストする。日次集計のテストでは外部 API をモックし、Node.js の SQLite にマイグレーションを適用して保存結果を確認する。

## CORS の許可オリジン

`wrangler.toml` の `[vars]` セクションで `ALLOWED_ORIGINS` をカンマ区切りで編集し、再デプロイする。

```toml
[vars]
ALLOWED_ORIGINS = "https://nibuno.github.io,http://localhost:5173"
```

## Rate Limit

各ルートは送信元 IP ごとに毎分10回まで。操作計測と「おまかせ」の回数は別々に数える。

## エンドポイント

### `POST /suggest`

Request:
```json
{ "text": "祝" }
```

Response:
```json
{ "colorIndex": 1, "fontIndex": 2, "reason": "祝いの朱色と格調ある明朝体", "fallback": false }
```

「動く文字」からは `{ "text": "ありがとう", "includeMotion": true }` を送る。成功時は色・フォントに加えて `motion`（例: `"bow"`）を返す。AIの提案を取得できなかったときは `motion` を省略し、画面で選択中の動きを保つ。

- `colorIndex`: 0..9（emoemo 側の `COLOR_OPTIONS` に対応）
- `fontIndex`: 0..5（emoemo 側の `FONTS` に対応）
- `reason`: 選んだ色とフォントの理由。モデルには40字以内と指示し、100字に達した場合は末尾を「…」にする
- `fallback`: AI判定なら `false`、フォールバックなら `true`
- Workers AI の JSON Schema 出力を使い、レスポンスを Workers 側でも検証する
- AI の呼び出しや出力検証に失敗した場合はランダムに選び、理由として「AI判定に失敗！代わりにemoemoがいい感じにしてみました」を返す

### `POST /event`

許可したオリジンから JSON を受け取り、`EVENTS` バインディングで `emoemo_events` に1件書き込む。ブラウザは `sendBeacon` で JSON 文字列を送る。成功時は 204、未定義のイベント・項目・値は 400 を返す。

```json
{ "name": "download_png", "background": "transparent", "color_index": 1, "font_index": 2 }
```

本文を拒否したときは、固定名 `invalid_event` と理由（`json`、`size`、`schema`）だけを記録する。オリジンやレート制限で拒否したリクエストは集計対象外。

「動く文字」に入ったときは `motion_open`、保存時は `download_motion_gif` を記録する。保存時の `blob2` は背景、`blob3` は8種類の動きのキー。既存の `auto_style_used` は、動きも適用できた場合だけ `blob2` が `motion` になる。
