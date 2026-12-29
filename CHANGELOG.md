# 更新履歴

## v0.8.0 — 管理台帳の使いやすさの改善

**管理台帳を開く URL をスタッフに案内してください。** 「管理台帳」タブは、ログインするまで表示されなくなりました。スタッフは `/#admin` を開いてログインします（講座モードでは、これまでどおり常に表示します）。DB マイグレーションの追加はありません。

### 変更
- **「管理台帳」タブを予約者に見せない**: ログイン中のスタッフにだけ表示します。台帳の保護は、これまでどおり管理者トークンで行います。`npm run demo` は管理台帳の URL も表示します。
- **台帳でお名前を見つけやすく**: 各予約の1行目にお名前を大きく表示し、予約番号は詳細の行に移しました。お名前のない予約には「お名前なし」と表示します。
- **確認画面にお名前を表示**: 台帳からのキャンセルと個人情報の削除で、取り違えに気づけるようにしました。
- **Enter キーで台帳にログイン**できるようにしました。

### 修正
- **開始時刻を過ぎた当日の予約に、押すとエラーになる「キャンセル」が出る問題**: サーバーの判定に合わせて「個人情報を削除」を表示します。

## v0.7.0 — 個人情報の削除と、表示・仕様のずれの修正

**DB マイグレーションが1つ増えます。Worker より先に適用してください**（自動デプロイではこの順に実行されます）。先に適用しても、v0.6.0 の Worker はそのまま動きます。

### 追加
- **個人情報の削除**: キャンセル済みか開始時刻を過ぎた予約から、お名前・ご連絡先・メモを削除できます。管理台帳の「個人情報を削除」ボタン、`POST /api/admin/bookings/erase-customer`、MCP の `admin_erase_customer` に対応しています。日時・メニュー・料金の記録は残ります。
- **保存期間を過ぎた分の一括削除**: SQL 関数 `clinic_erase_customers_before` を追加しました。DB の所有者だけが実行できます。手順は[運用セットアップ手順](docs/release.md)にあります。

### 修正
- **予約が 1,000 件を超えると、満員の日が空きと表示される問題**: Supabase の行数上限で予約の一部が届かず、選べないはずの枠を案内していました。二重予約は DB が防いでいました。
- **施術後の準備時間（`bufferMinutes`）が予約者に見える問題**: 60分の施術に準備15分を設定すると「09:00〜10:15」と表示していました。画面・控え・`.ics`・API・Webhook の終了時刻を、施術の終了時刻（10:00）にしました。準備時間の枠はこれまでどおり確保し、管理台帳にだけ表示します。
  - **API を利用している場合の注意**: `bufferMinutes` を設定したメニューでは、`end` の意味が「確保した枠の終わり」から「施術の終わり」に変わります。枠の終わりは、管理 API の `blockedUntil` で確認できます。更新前に保存した予約の `end` は変わりません。
- **MCP 仕様とのずれ**: `GET /api/mcp` に 405 を返し、JSON-RPC のバッチを受け付けるようにしました。
- **`.ics` が RFC 5545 に沿っていない問題**: 時刻を UTC で書き、長い行を折り返すようにしました。
- **`locale` が日付に反映されない問題**: 画面と控えの日付・曜日を `locale` に合わせて表示します。
- OpenAPI で `quote` を「署名付き」と説明していた誤りを直しました。

### テスト
- 同時予約のテストを、Worker が実際に使う `clinic_create_booking` に対して行うようにしました。

## v0.6.0 — 設定名の書き間違いを検出

**`clinic.json` に独自の項目を書いている場合は、更新前に削除してください。** 残っていると起動しなくなります。DB マイグレーションの追加はありません。

### 修正
- **`clinic.json` の設定名の書き間違いをエラーに**: これまでは `closedDates` を `closedDate` と書き間違えても無視され、休診日に予約が入るおそれがありました。使えない設定名があると、該当する名前と使える名前の一覧を示して起動を止めます。メニュー（`services`）の中の設定名も対象です。
  - 更新後に `npm run check` を実行すると、使えない設定名が残っていないか確認できます。
  - メニューの院内用メモ `memo` は引き続き使えます（画面や API には出ません）。[clinic.schema.json](clinic.schema.json) にも追加しました。

## v0.5.1 — 別サイトからの予約 API 利用の修正

`ALLOWED_ORIGINS` を使わない場合、更新は必須ではありません。DB マイグレーションの追加はありません。

### 修正
- **`ALLOWED_ORIGINS` に指定したサイトのブラウザから、予約 API を呼べない問題を修正**: 事前確認（プリフライト）への応答と CORS ヘッダーを追加しました。これまでは設定しても、ブラウザがすべての呼び出しを止めていました。
  - 使えるのは公開の予約 API と公開 MCP ツールだけです。管理台帳と管理者トークンは、これまでどおり別サイトから使えません。講座モードでは無効です。
  - 末尾の `/` や大文字の違いは吸収します。`*`、パス付き、`http://`（ローカルを除く）、`null` は無視し、警告をログに残します。
- **設定場所の案内を修正**: `ALLOWED_ORIGINS`・`ALLOWED_FRAME_ANCESTORS`・`AUTH_MODE`・`DEFAULT_WORKSPACE_ID` は `.dev.vars` に書いても反映されません。[cloudflare.config.ts](cloudflare.config.ts) の値を変更してください。
- `npm run dev` でも、プリフライトに本番と同じ Worker が応答するようにしました。

## v0.5.0 — Workers 上の接続不具合の修正・予約時の必須項目

**v0.4.1 以前をお使いの方は更新してください。** Cloudflare Workers 上で DB に接続できず、空き枠確認と予約が失敗する不具合を修正しています。DB マイグレーションの追加はありません。

### 追加
- **予約時の必須項目を設定可能に**: [clinic.json](clinic.json) の `requiredCustomerFields` で、お名前（`customerName`）と連絡先（`customerContact`）を必須にできます。画面に「必須」と表示し、REST / MCP からの未入力の予約も `400 VALIDATION_ERROR` で拒否します。
  - 配布する `clinic.json` では両方を必須にしました。初期設定のまま公開しても、匿名では予約できません。
  - 既存の `clinic.json` に項目がない場合は、従来どおり任意です。匿名予約を止めるには `"requiredCustomerFields": ["customerName", "customerContact"]` を追加してください。
  - 確認するのは入力の有無だけです。でたらめな値による大量予約は防げません（[docs/design.md](docs/design.md) を参照）。

### 修正
- **Cloudflare Workers 上で DB と Webhook に接続できない問題を修正**: workerd が受け付けない `redirect: 'error'` を `'manual'` に変更しました。これまでは空き枠確認・予約・台帳がすべて `502 UPSTREAM_ERROR` になり、Webhook も送信されませんでした。リダイレクトに追従しない（秘密鍵を別ホストへ送らない）動作は変わりません。
- **空き状況の計算を軽量化**: タイムゾーン変換を必要な日だけに絞り、`GET /api/availability` の CPU 時間を大幅に削減しました。返却内容は変わりません。
- **管理者トークンの試行回数制限を修正**: 照合の前に回数を数えるようにし、上限到達後は正しいトークンでも `429` を返します。管理者のリクエストも同一 IP につき `AUTH_LIMIT`（既定は毎分60回）の対象になります。
- **予約直後に通信が切れても、予約の控えを受け取り直せるように修正**: これまでは再送しても `cancelToken` が返らず、画面からやり直すと自分の予約とぶつかって `409` になり、予約者が自分でキャンセルできませんでした。
  - 画面は同じ内容の再送に同じ `Idempotency-Key` を使い、「もう一度確認する」で同じ予約と `cancelToken` を受け取ります。
  - API / MCP では、`Idempotency-Key` が UUID のときだけ再送でも同じ `cancelToken` を返します。推測できるキーでは従来どおり返しません。
  - UUID のキーは変換した値だけを DB に保存します。DB マイグレーションは不要です。

### 品質
- 本番と同じ workerd ランタイムで外部通信を検証する `tests/workerd.test.ts` を追加（`npm test` に含まれます）。

## v0.4.1 — UI/UX・埋め込み・ディープリンク改善

### UI / UX・埋め込み改善
- **ハッシュルーティング（ディープリンク）**: `/#cancel?token=...`（アドレスバーからトークンを即時除去してフォーム入力）および `/#admin?date=YYYY-MM-DD` に対応。
- **予約控えの保護と `.ics` 出力**: 完了モーダルに「控えをコピー（キャンセル URL 含む）」と RFC 5545 準拠「カレンダーに追加（`.ics`）」を追加。モーダルを閉じてもタブ内に「直前の予約控えを再表示」バーを表示。
- **管理台帳の日付クイック移動**: `‹ 前日` / `今日` / `翌日 ›` ボタンを追加。
- **安全な `iframe` 埋め込み＆テーマ変数**: オプトイン環境変数 `ALLOWED_FRAME_ANCESTORS`＋`/?embed=1` 専用モードを追加（既定はクリックジャッキング防御の `DENY` を維持）。[public/style.css](public/style.css) を `:root` テーマトークンベースに整理。

## v0.4.0 — 実務 OSS スターター＆AI エージェント対応

学習教材から「実務でも使える超軽量 OSS 予約システム雛形＋AI エージェントネイティブ基盤」へ再構成しました。

### アーキテクチャ・認証・実務機能

- **プラガブル認証モデル（`public` / `workshop`）**: 既定を「公開予約フォーム＋セルフキャンセル（一度限りの暗号トークン `cancelToken`）＋Bearer 認証の管理台帳（`ADMIN_API_TOKEN`）」へ移行。多人数ハンズオン用の `workshop` モードもオプションとして維持。
- **設定モデルの拡張（[clinic.schema.json](clinic.schema.json) 付き）**: `timezone`（任意の IANA タイムゾーン）、`locale`、`currency`、`bookingWindowDays`（1〜90日）、`leadTimeMinutes`、`weekdayHours`（曜日別営業時間）、`closedDates`（臨時休診日）、`bufferMinutes`（施術後バッファ）に対応。
- **DB・API 強化（マイグレーション `20261220000000_starter_features.sql`）**:
  - 顧客情報（任意の `customerName`, `customerContact`, `notes`）と `cancelled_at` を追加。公開空き確認 `clinic_busy_range` からは PII を一切返却しない分離設計。
  - 予約作成時の `Idempotency-Key` による冪等リトライ、予約番号衝突時の自動リトライ、過去予約のキャンセル禁止、管理台帳のページネーション（1,000 件上限問題の解消）を実装。
  - `GET /api/availability` を追加し、初回表示時の最大 14 回直列 N+1 リクエストを 1 リクエストへ削減。
  - `GET /api/health`、非同期 HMAC-SHA256 署名付き Webhook（`WEBHOOK_URL` / `WEBHOOK_SECRET`）、ローカル/セルフホスト Supabase・カスタムドメイン接続に対応。

### AI エージェント対応

- ステートレス **MCP（Model Context Protocol）JSON-RPC 2.0 エンドポイント**（`POST /api/mcp`）を追加。公開予約ツール 5 種と管理者ツール 2 種を提供。
- **OpenAPI 3.1 仕様**（`GET /api/openapi.json`）と **`GET /llms.txt`**、機械可読エラーコード（`ErrorCode`）を追加。
- AI コーディングエージェント向けガイド [AGENTS.md](AGENTS.md) と連携ガイド [docs/ai-agents.md](docs/ai-agents.md) を追加。

### OSS 基盤・DX・品質

- 共通型・バリデータを `src/shared/` へ統合し、`scripts/demo.ts` を Vite バンドラ＋動的 `public/` 配信へ刷新。
- 5xx / PostgREST / Webhook 失敗時の PII・秘密情報フリー構造化 JSON ログ（`src/logger.ts`）を導入。
- Biome（`npm run lint` / `npm run format`）、`.editorconfig`、`.github/dependabot.yml`、`package.json` OSS メタデータを追加。
- `scripts/package.ts` の全ファイル手動ホワイトリストを廃止し、`.gitattributes`＋秘密ファイル検出ベースの `git archive` へ移行。
- `docs/対応環境.md` を `docs/compatibility.md` に改名し、フロントエンドの任意日数ページング・`handle()` の設定 DI を整備。

## v0.3.0 — 初回の GitHub リリース

日本の鍼灸院・整骨院を題材に、予約ルールを実装して検証する学習用キット（PGlite 体験版、GiST 排他制約、席別 Basic 認証、CI/CD 配布）として初公開。
