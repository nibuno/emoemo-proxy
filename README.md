# emoemo-proxy

[emoemo](https://github.com/nibuno/emoemo) の「おまかせ」ボタン用 Cloudflare Workers プロキシ。

テキストを受け取り、Cloudflare Workers AI（Llama 3.1 8B）で文字色とフォントを選んで返すだけの薄い中継サーバー。

## 構成

```
ブラウザ (github.io)
  ↓ POST /suggest { text }
Workers (ここ)
  ↓ env.AI.run("@cf/meta/llama-3.1-8b-instruct", ...)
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

## CORS の許可オリジン

`wrangler.toml` の `[vars]` セクションで `ALLOWED_ORIGINS` をカンマ区切りで編集し、再デプロイする。

```toml
[vars]
ALLOWED_ORIGINS = "https://nibuno.github.io,http://localhost:5173"
```

## Rate Limit

MVP では実装していない。気になる規模になったら:

- Cloudflare ダッシュボード → Security → WAF → Rate Limiting Rules で IP ごとのしきい値を設定
- もしくは Workers Rate Limiting API を `src/index.ts` に組み込む

## エンドポイント

### `POST /suggest`

Request:
```json
{ "text": "祝" }
```

Response:
```json
{ "colorIndex": 1, "fontIndex": 2, "reason": "祝いの朱色と格調ある明朝体" }
```

- `colorIndex`: 0..9（emoemo 側の `COLOR_OPTIONS` に対応）
- `fontIndex`: 0..5（emoemo 側の `FONTS` に対応）
- 値は Workers 側で必ずクランプされる
- AI が JSON を壊して返した場合はランダムフォールバック
