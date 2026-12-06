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

## 前提

- Cloudflare アカウント（無料プランで OK、クレカ登録不要）
- Node.js 18+

## セットアップ & デプロイ

```sh
npm install
npx wrangler login          # ブラウザが開いて "Allow" を押す
npx wrangler deploy         # 初回のみ Workers AI の規約同意を求められたら OK する
```

デプロイ成功時に `https://emoemo-proxy.<your-subdomain>.workers.dev` のような URL が表示される。これを emoemo 側の `.env.production`（またはローカルなら `.env.local`）の `VITE_AUTO_STYLE_ENDPOINT` に設定する。

```
VITE_AUTO_STYLE_ENDPOINT=https://emoemo-proxy.xxx.workers.dev
```

## ローカル開発

```sh
npm run dev  # wrangler dev が立ち上がる
```

操作計測のテストは Node.js 24 で `npm test` を実行する。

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
- `reason`: 選んだ色とフォントの理由（40字以内）
- `fallback`: AI判定なら `false`、フォールバックなら `true`
- Workers AI の JSON Schema 出力を使い、レスポンスを Workers 側でも検証する
- AI の呼び出しや出力検証に失敗した場合はランダムに選び、理由として「AI判定に失敗！代わりにemoemoがいい感じにしてみました」を返す

### `POST /event`

許可したオリジンから JSON を受け取り、`EVENTS` バインディングで `emoemo_events` に1件書き込む。ブラウザは `sendBeacon` で JSON 文字列を送る。成功時は 204、未定義のイベント・項目・値は 400 を返す。

```json
{ "name": "download_png", "background": "transparent", "color_index": 1, "font_index": 2 }
```

本文を拒否したときは、固定名 `invalid_event` と理由（`json`、`size`、`schema`）だけを記録する。オリジンやレート制限で拒否したリクエストは集計対象外。

初回デプロイ前に Cloudflare のアカウントで Workers Analytics Engine を有効にする。

「動く文字」に入ったときは `motion_open`、保存時は `download_motion_gif` を記録する。保存時の `blob2` は背景、`blob3` は8種類の動きのキー。既存の `auto_style_used` は、動きも適用できた場合だけ `blob2` が `motion` になる。
