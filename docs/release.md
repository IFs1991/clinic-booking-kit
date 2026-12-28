# デプロイ・運用セットアップ手順

本リポジトリは Cloudflare Workers（`cf` CLI）＋ Supabase PostgreSQL への本番デプロイと、CI/CD による自動検証・リリースを前提に設計されています。

## 1. 事前準備（Supabase + Cloudflare）

### Supabase（クラウド / カスタムドメイン / ローカル）

- **Supabase クラウド**: プロジェクトを作成し Data API（`public` スキーマ）を有効化。`SUPABASE_URL` と Secret Key（`sb_secret_...`）を用意します。
- **カスタムドメイン / セルフホスト / ローカル**: `src/supabase.ts` は任意の `https://` URL（およびローカル開発の `http://127.0.0.1:...`）と、`sb_secret_...` または `service_role` JWT キーの両方に対応しています。
- **マイグレーション適用（手動初回）**:

```bash
npx supabase login
npx supabase db push --remote=YOUR_PROJECT_REF --dry-run --skip-vault
npx supabase db push --remote=YOUR_PROJECT_REF --skip-vault
```

新規環境では `supabase/migrations/` 配下の SQL が時系列順に適用されます。適用済みマイグレーションは書き換えず、変更時は新しい SQL ファイルを追加してください。

### Cloudflare Workers

- [cloudflare.config.ts](../cloudflare.config.ts) の `worker.name` を自分のアカウント内で一意な名前に設定します。
- **リージョナル DB 近接配置（Placement）**: Supabase のリージョンに合わせて [cloudflare.config.ts](../cloudflare.config.ts) に `placement` を設定すると往復遅延を抑えられます（例: 東京リージョンの Supabase なら `placement: { mode: 'targeted', region: 'aws:ap-northeast-1' }`、複数バックエンドや未定の場合は `placement: { mode: 'smart' }`）。
- **Rate Limiting Namespace**: `cloudflare.config.ts` の `AUTH_LIMIT` / `READ_LIMIT` / `WRITE_LIMIT` の `namespace`（`61031`〜`61033`）は Cloudflare アカウント単位の数値 ID です。同一アカウント内の別 Worker と競合する場合は別番号へ変更してください。`AUTH_LIMIT`（既定は IP ごとに毎分60回）は正しい管理者トークンのリクエストも数えるため、管理 API を高頻度で呼ぶ場合は上限を調整してください。

## 2. 環境変数・シークレット設定

### 本番スターターモード（推奨・既定）

| 変数 / Secret | 種別 | 用途 |
| --- | --- | --- |
| `SUPABASE_URL` | Secret / Var | Supabase API URL（例: `https://<ref>.supabase.co` またはカスタムドメイン） |
| `SUPABASE_SECRET_KEY` | Secret | Data API Secret Key（`sb_secret_...`）または `service_role` JWT |
| `ADMIN_API_TOKEN` | Secret | 管理台帳・`/api/admin/*`・管理 MCP ツール用の 16 文字以上のランダムトークン（例: `openssl rand -base64 32`） |
| `DEFAULT_WORKSPACE_ID` | Var（任意） | テナント識別子 UUID（未設定時は `10000000-0000-4000-8000-000000000001`） |
| `ALLOWED_ORIGINS` | Var（任意） | 別サイトのブラウザから公開予約 API を呼ぶ場合の許可 Origin（HTTPS、カンマまたは空白区切り。例: `https://your-site.example`）。管理 API は対象外 |
| `ALLOWED_FRAME_ANCESTORS` | Var（任意） | 既存 HP へ `iframe` 埋め込み（`/?embed=1`）を許可する HTTPS Origin（カンマまたは空白区切り。未設定時は埋め込み禁止） |
| `WEBHOOK_URL` | Secret（任意） | 予約作成・キャンセル通知先 HTTPS URL |
| `WEBHOOK_SECRET` | Secret（任意） | Webhook 署名用秘密鍵（`X-Clinic-Signature: sha256=<hex>` を付与） |

種別が **Var** の項目は、[cloudflare.config.ts](../cloudflare.config.ts) の `bindings.text('')` に値を書いてビルド・デプロイします。`.dev.vars` に書いても反映されません。

ローカル開発では **Secret** を [.dev.vars.example](../.dev.vars.example) からコピーした `.dev.vars` に設定し、`npm run dev` で起動します。

### オプション：講座（Workshop）モード

複数受講者へ個別の隔離ワークスペース（Basic 認証・有効期限付き）を配布する場合は、`ADMIN_API_TOKEN` を使わず `AUTH_MODE=workshop` と `WORKSHOP_ACCESS` を設定します。

```bash
npm run seats -- 10 24
```

ホームディレクトリの `clinic-booking-access/session-*` に `worker.txt`（講師専用の `WORKSHOP_ACCESS` JSON）と `seat001.txt`〜`seat010.txt` が生成されます。特定の席だけ停止する場合は `WORKSHOP_ACCESS` の `disabled` 配列に番号を追加して再デプロイします。

## 3. GitHub Actions 自動デプロイ設定

Environment `production` を作成し、デプロイ許可ブランチを既定ブランチ（`main`）に限定した上で以下を設定します。

| 設定場所 | 名前 | 値・用途 |
| --- | --- | --- |
| `production` Variables | `SUPABASE_PROJECT_REF` | Supabase プロジェクト ID（マイグレーション適用に使用） |
| `production` Variables | `SUPABASE_URL`（任意） | カスタムドメインを使う場合のみ指定（未設定時は `SUPABASE_PROJECT_REF` から自動構成） |
| `production` Variables | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare アカウント ID（32桁 hex） |
| `production` Secrets | `SUPABASE_ACCESS_TOKEN` | Supabase CLI マイグレーション用アクセストークン |
| `production` Secrets | `SUPABASE_SECRET_KEY` | Supabase Data API 秘密鍵 |
| `production` Secrets | `ADMIN_API_TOKEN` | 管理者 API / 台帳用トークン（16文字以上） |
| `production` Secrets | `CLOUDFLARE_API_TOKEN` | Workers デプロイ権限付きトークン |
| `production` Secrets | `WEBHOOK_URL` / `WEBHOOK_SECRET`（任意） | 非同期通知 Webhook 設定 |
| `production` Secrets | `WORKSHOP_ACCESS`（任意） | 講座モードを使う場合のみ設定 |
| Repository Variables | `ENABLE_DEPLOY` | 自動デプロイを有効にするとき `true` を設定 |

## 4. CI/CD の動作とリリース

- **PR / ブランチ push / 手動実行**: 3 OS で `lint`・`typecheck`・`test`、PostgreSQL 17 コンテナで全マイグレーション＋同時予約テスト、ZIP 生成＋展開後の `npm run check`・`npm run test:browser` を実行。
- **既定ブランチ push（`ENABLE_DEPLOY=true`）**: 検証済みビルドを使い、Supabase マイグレーション適用 → Cloudflare Worker 配備を実行。
- **`vX.Y.Z` タグ push**: `package.json` のバージョンと一致することを検証し、ZIP と SHA-256 を GitHub Releases に公開。

配布用アーカイブの作成は `npm run package:zip` です。`.gitattributes` の `export-ignore` に従うため、ファイル追加のたびにリストを手動更新する必要はありません（ただし秘密ファイルが誤ってコミットされている場合は自動的に失敗します）。

## 5. 障害・ロールバック対応

- **5xx / 502 が発生した場合**: Cloudflare Workers Logs で `supabase.rpc_error` / `supabase.network_error` / `worker.unhandled_error` の構造化 JSON ログを確認してください（秘密鍵・PII はログに出力されません）。
- **外形監視**: 認証不要の `GET /api/health` を監視エンドポイントに指定できます。
- **DB 更新後に Worker 配備が失敗した場合**: マイグレーションは後方互換（追加のみ）で設計されているため、原因解消後に Worker 配備を再実行してください。適用済み DB のリセットは行わないでください。

## 6. 個人情報の削除

- **1件ずつ**: 管理台帳で、キャンセル済みか前日以前の予約の「個人情報を削除」を押します。当日の開始時刻を過ぎた予約は、API か MCP で削除できます。
- **保存期間を過ぎた分をまとめて**: Supabase の SQL Editor で次を実行すると、365日より前の予約から、お名前・ご連絡先・メモを削除して件数を返します。元には戻せないため、先にバックアップの要否を確認してください。

```sql
select public.clinic_erase_customers_before('10000000-0000-4000-8000-000000000001', current_date - 365);
```

最初の引数は台帳の ID です。`DEFAULT_WORKSPACE_ID` を設定している場合は、その値に置き換えてください。

日時・メニュー・料金の記録は残ります。Supabase のバックアップに含まれる分は、バックアップの保存期間が過ぎるまで残ります。
