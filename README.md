# Clinic Booking Kit

**ハンズオンに参加する方へ**　[実習ガイド](docs/workshop.md) を開いてください。自分の Windows PC で起動する方は [図解付きの起動手順（A4・1枚）](docs/quickstart-windows.pdf) から始められます。

**TypeScript / Cloudflare Workers / Supabase PostgreSQL** で動く、超軽量・ゼロランタイム依存・**AI エージェント対応（MCP / OpenAPI / llms.txt）**の OSS 予約システムスターターです。

鍼灸院・整骨院・個人サロン・カウンセリングなどの単店舗予約を想定し、「PostgreSQL の GiST 排他制約による二重予約防止」「サーバー主導の料金・時間検証（`quote`）」「公開予約と管理台帳の権限分離」「AI コーディングエージェントによるルール改造のしやすさ」を最小コードで実現しています。

## 主な特徴

- **二重予約を DB レベルで確実に防止**: PostgreSQL の GiST 排他制約（拡張不要のカスタム range 型）＋ `pg_advisory_xact_lock`、さらに RLS＋テーブル直接権限全剥奪＋`SECURITY DEFINER` RPC で堅牢に隔離。
- **公開予約と管理機能の分離**: 予約フォーム・空き状況・セルフキャンセル（予約ごとの暗号トークン `cancelToken`）は公開、管理台帳と管理者キャンセルは `Authorization: Bearer <ADMIN_API_TOKEN>` で保護。オプションで多人数ハンズオン用の `workshop` モードも切替可能。
- **AI エージェントネイティブ**:
  - ステートレス **MCP エンドポイント**（`POST /api/mcp`）で予約・空き確認・キャンセル・管理台帳操作に対応
  - **OpenAPI 3.1**（`GET /api/openapi.json`）と **`GET /llms.txt`** を標準配信
  - **`Idempotency-Key`** 対応と機械可読エラーコード（`SLOT_CONFLICT`, `QUOTE_STALE`, `BOOKING_CUTOFF` 等）でエージェントのリトライを安全化
  - コーディングエージェント向けガイド [AGENTS.md](AGENTS.md) と設定スキーマ [clinic.schema.json](clinic.schema.json) を同梱
- **ゼロクラウドで即体験**: `npm run demo`（PGlite インメモリ PostgreSQL）で、アカウント不要で画面・REST API・MCP まで手元で即検証可能。
- **柔軟な店舗ルール設定**: [clinic.json](clinic.json) でタイムゾーン、通貨・ロケール、予約受付日数（最大90日）、受付締切（`leadTimeMinutes`）、曜日別営業時間（`weekdayHours`）、臨時休診日（`closedDates`）、施術後バッファ（`bufferMinutes`）を設定可能。
- **非同期通知フック**: `WEBHOOK_URL` / `WEBHOOK_SECRET` を設定すると、予約作成・キャンセル時に HMAC-SHA256 署名付き Webhook を `ctx.waitUntil` で非同期送信。

## クイックスタート（クラウド不要・30秒）

Node.js 22.19+（推奨：24 LTS）を用意して実行します。

```bash
npm ci
npm run demo
```

コンソールに以下が表示されます：

- Web UI: `http://127.0.0.1:5173/`（予約フォーム・予約のキャンセル）
- 管理台帳: `http://127.0.0.1:5173/#admin`
- 管理台帳 / Admin API / Admin MCP 用の一時 `ADMIN_API_TOKEN`
- OpenAPI 3.1: `http://127.0.0.1:5173/api/openapi.json`
- MCP Endpoint: `http://127.0.0.1:5173/api/mcp`
- AI Agent Guide: `http://127.0.0.1:5173/llms.txt`

> `npm run demo` はメモリ上の PGlite を使います。Ctrl+C で終了すると予約データは消去されます。

## 技術スタック

| 領域 | 技術 |
| --- | --- |
| フロントエンド | バニラ TypeScript / HTML / CSS / Vite（ゼロフレームワーク、軽量バンドル） |
| API / MCP / 配信 | Cloudflare Workers / `cf` CLI / Web Crypto API / Rate Limiting |
| データベース | Supabase PostgreSQL / PostgREST / GiST 排他制約 / RLS / `SECURITY DEFINER` RPC |
| 品質保証 | Biome / TypeScript Strict / `node:test` + PGlite / PostgreSQL 17 並列テスト / Headless Chrome |

## 設定のカスタマイズ（`clinic.json`）

[clinic.json](clinic.json) は [clinic.schema.json](clinic.schema.json) による補完・検証に対応しています。使えない設定名があると、書き間違いに気づけるよう起動時にエラーになります。

| 項目 | 説明 | 初期値 |
| --- | --- | --- |
| `name` | 店舗・院の表示名 | `"こもれび鍼灸院"` |
| `timezone` | IANA タイムゾーン（例: `"Asia/Tokyo"`, `"America/New_York"`） | `"Asia/Tokyo"` |
| `locale` / `currency` | 金額・日付のロケールと ISO 4217 通貨コード（画面の文言は日本語） | `"ja-JP"` / `"JPY"` |
| `bookingWindowDays` | 本日から何日先まで予約を受け付けるか（1〜90） | `14` |
| `leadTimeMinutes` | 開始時刻の何分前まで予約を受け付けるか | `0` |
| `requiredCustomerFields` | 予約時に必須とする項目（`"customerName"`＝お名前、`"customerContact"`＝メールまたは電話番号）。`[]` にするか省略すると匿名予約も受け付けます | `["customerName","customerContact"]` |
| `hours` | 標準の営業時間（重複しない `[開始, 終了]` 配列） | `[["09:00","12:00"],["13:00","18:00"]]` |
| `weekdayHours` | 曜日別の上書き営業時間（例: 土曜午前のみ `{"6":[["09:00","13:00"]]}`） | `{}` |
| `closedWeekdays` | 定休曜日（日曜 `0` 〜 土曜 `6`） | `[0]` |
| `closedDates` | 祝日・臨時休診日（`YYYY-MM-DD` 配列。既存予約は保持） | `[]` |
| `stepMinutes` | 開始時刻の間隔（分） | `30` |
| `services` | `id`, `name`, `minutes`, `bufferMinutes`, `price`、院内用の `memo`（公開されません） | 3メニュー |

## 既存サイトへの埋め込み・テーマ・ディープリンク

- **`iframe` 埋め込み**: [cloudflare.config.ts](cloudflare.config.ts) の `ALLOWED_FRAME_ANCESTORS` に `https://your-clinic-site.example` を設定すると、指定オリジンからの埋め込みのみ CSP `frame-ancestors` で許可されます（未設定時は既定で `DENY` / `'none'`）。`?embed=1` を付けるとヘッダー・フッターを隠したフォーム専用表示になります。
  ```html
  <iframe src="https://booking.example/?embed=1" width="100%" height="780" style="border:0"></iframe>
  ```
- **自作の画面から予約 API を呼ぶ**: [cloudflare.config.ts](cloudflare.config.ts) の `ALLOWED_ORIGINS` に `https://your-clinic-site.example` のように指定すると、そのサイトのブラウザから公開の予約 API を直接呼べます（管理 API は対象外）。
  ```js
  const clinic = await fetch('https://booking.example/api/clinic').then((r) => r.json())
  ```
- **ブランド色・フォントの変更**: [public/style.css](public/style.css) 冒頭の `:root` テーマ変数（`--brand`, `--brand-hover`, `--brand-soft`, `--paper`, `--ink`, `--font-serif` 等）を書き換えるだけで全体の配色を切り替えられます。
- **URL ハッシュによるディープリンク**:
  - `/#cancel?token=<cancelToken>`: セルフキャンセル画面を開きトークンを自動入力（直後にアドレスバーからトークンを除去）
  - `/#admin` / `/#admin?date=YYYY-MM-DD`: 管理台帳の指定日を直接表示。「管理台帳」タブはログイン中だけ表示されるため、スタッフはこの URL をブックマークして開きます

## 実 DB（Supabase / ローカル Supabase）とつなぐ

1. Supabase プロジェクト（または `npx supabase start` のローカル環境）にマイグレーションを適用します（手順は [docs/release.md](docs/release.md)）。
2. [.dev.vars.example](.dev.vars.example) を `.dev.vars` にコピーし、`SUPABASE_URL`・`SUPABASE_SECRET_KEY`・`ADMIN_API_TOKEN`（16文字以上のランダム文字列）を設定します。
3. `npm run dev` を実行し、`http://127.0.0.1:5173` を開きます。

## 開発と検証

```bash
npm run check         # Biome lint + 4 tsconfig 型検査 + PGlite テスト + cf build + deploy dry-run
npm test              # 単体・結合テストのみ
npm run test:browser  # Headless Chrome での画面 E2E テスト
npm run format        # Biome による自動フォーマット
```

## ドキュメント

- [AI エージェント連携ガイド（MCP / OpenAPI / llms.txt）](docs/ai-agents.md)
- [AI コーディングエージェント向け設計・不変条件ガイド](AGENTS.md)
- [予約ルール・セキュリティ・データ設計](docs/design.md)
- [デプロイ・Supabase 接続・Webhook・講座モード手順](docs/release.md)
- [対応環境と起動モード](docs/compatibility.md)
- [4時間ハンズオン実習ガイド（教材モード向け）](docs/workshop.md)
- [コントリビューション手順](CONTRIBUTING.md) ・ [セキュリティ報告](SECURITY.md) ・ [変更履歴](CHANGELOG.md) ・ [行動規範](CODE_OF_CONDUCT.md)

> **本番運用時の注意**: 個人情報を扱う本番環境では、プライバシーポリシー・データ保持期間（[個人情報の削除手順](docs/release.md#6-個人情報の削除)）・バックアップ復元・メール/SMS 通知・必要に応じた Bot 対策（Cloudflare Turnstile 等）を自院の要件に合わせて整備した上で公開してください。

[MIT License](LICENSE)
