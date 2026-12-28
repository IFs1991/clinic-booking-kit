# 予約ルール・セキュリティ・データ設計

## 1. アーキテクチャ概要

Clinic Booking Kit は **Browser / AI Agent → Cloudflare Worker → Supabase PostgREST RPC → PostgreSQL** のシンプルな 3 層構成です。ブラウザには DB 秘密鍵を一切渡さず、すべての予約ルール計算・認証・入力検証を Worker と PostgreSQL で二重に担保します。

```
Browser / AI Agent (REST or MCP)
  └─▶ Cloudflare Worker (src/worker.ts)
        ├─ 認証・テナント解決 (src/auth.ts)
        ├─ 予約ルール・タイムゾーン・quote 検証 (src/booking.ts)
        ├─ MCP / OpenAPI / llms.txt (src/mcp.ts, src/openapi.ts)
        ├─ 非同期 Webhook 通知 via ctx.waitUntil (src/notify.ts)
        └─ Supabase PostgREST RPC (src/supabase.ts)
              └─ PostgreSQL (RLS + SECURITY DEFINER + GiST 排他制約 + Advisory Lock)
```

## 2. 認証・認可モデル（プラガブル構成）

| モード | 有効化条件 | 公開予約フォーム・空き枠 | 予約キャンセル | 管理台帳・管理操作 |
| --- | --- | --- | --- | --- |
| `public`（既定・スターター） | `ADMIN_API_TOKEN` を設定（または `AUTH_MODE=public`） | 認証不要（IP 単位レート制限） | 作成時に返る予約ごとの `cancelToken`（SHA-256 ハッシュ照合） | `Authorization: Bearer <ADMIN_API_TOKEN>`（定数時間検証。成否にかかわらず照合前に IP 単位で `AUTH_LIMIT` を消費） |
| `workshop`（講座用オプション） | `WORKSHOP_ACCESS` を設定し `ADMIN_API_TOKEN` 未設定（または `AUTH_MODE=workshop`） | 席ごとの Basic 認証（期限・無効化あり） | ログイン中の席で操作可 | 同一席の独立ワークスペースを操作可 |

- **AI エージェント対応の CSRF 設計**:
  - `public` モードではブラウザが自動付与する認証情報（Cookie / Basic 認証）を持たないため、非ブラウザクライアント（AI エージェント、MCP クライアント、`curl`）は `Origin` ヘッダなしでそのまま呼び出せます。ブラウザ由来の `Origin` ヘッダが存在する場合のみ同一オリジン（または `ALLOWED_ORIGINS`）を検証します。
  - `ALLOWED_ORIGINS` に指定したオリジンには、公開の予約 API と `POST /api/mcp` に限って CORS を許可します。個人情報を返す `/api/admin/*` は対象外で、`Authorization` ヘッダも許可しないため、別サイトから管理者トークンは使えません。
  - この制限はブラウザにだけ効きます。`curl` などからの呼び出しを防ぐものではありません。
  - `workshop` モードでは Basic 認証がブラウザに保持されるため、従来どおり同一 `Origin`＋カスタムヘッダ（`X-Clinic-Request: 1`）を必須とします。

## 3. API エンドポイント

| 操作 | エンドポイント | 権限 | 概要 |
| --- | --- | --- | --- |
| 稼働確認 | `GET /api/health` | Public | ステータス・バージョン・認証モード・タイムゾーン |
| AI 向け発見 | `GET /llms.txt` / `GET /api/openapi.json` | Public | エージェント向け手順書と OpenAPI 3.1 仕様 |
| 店舗情報 | `GET /api/clinic` | Public | 院名、タイムゾーン、通貨、受付期間、メニュー＋`quote` |
| 期間空き状況 | `GET /api/availability?serviceId=...` | Public | 予約可能期間全体の空き枠数を **1 クエリ** で返却（N+1 回避、PII ゼロ） |
| 日別空き枠 | `GET /api/slots?date=YYYY-MM-DD&serviceId=...` | Public | 指定日の開始時刻一覧（PII ゼロ） |
| 予約作成 | `POST /api/bookings` | Public | `date`, `time`, `serviceId`, `quote`＋顧客情報（`requiredCustomerFields` の項目は必須）。`Idempotency-Key` 対応。完了時に `cancelToken` を返却 |
| セルフキャンセル | `POST /api/bookings/cancel` | Public (`cancelToken`) | トークン照合で未来の予約をキャンセル |
| 管理台帳 | `GET /api/admin/bookings?date=YYYY-MM-DD&limit=50&offset=0` | Admin (`Bearer`) | 顧客情報・キャンセル履歴を含むページネーション付き台帳 |
| 管理キャンセル | `POST /api/admin/bookings/cancel` | Admin (`Bearer`) | 予約 UUID 指定で未来の予約をキャンセル |
| 個人情報の削除 | `POST /api/admin/bookings/erase-customer` | Admin (`Bearer`) | キャンセル済みか開始時刻を過ぎた予約から、お名前・ご連絡先・メモを削除 |
| MCP | `POST /api/mcp` | Public / Admin (`Bearer`) | ステートレス MCP JSON-RPC 2.0 ツール実行 |

## 4. データ整合性・二重予約防止・冪等性

1. **サーバー主導の条件確定（`quote` 照合）**:
   - 画面表示から確定までの間にメニュー料金・時間・名称・バッファが変わった場合、`quote` 不一致により DB 書き込み前に `409 QUOTE_STALE` を返却します。
   - 確定済み予約には時点スナップショット（`service_name`, `price`, `start_time`, `end_time`）を保存するため、後からメニュー改定しても過去予約は壊れません。
2. **施術後バッファ（`bufferMinutes`）**:
   - `bufferMinutes > 0` を設定したメニューは、`[start_time, start_time + minutes + bufferMinutes)` を予約区間として PostgreSQL の排他制約で一体確保します。
   - 予約者に見せる終了時刻（`end`）は施術の終わりです。確保した枠の終わりは、管理台帳の `blockedUntil` でだけ返します。DB では `end_time` が枠の終わり、`service_end_time` が施術の終わりです。
3. **二重予約の最終防御（GiST + Advisory Lock）**:
   - `clinic_no_overlap` GiST 排他制約が同一 `workspace_id` かつ `status = 'booked'` の `[start_time, end_time)` 重複を SQLSTATE `23P01` で拒否し、Worker が `409 SLOT_CONFLICT` に変換します。
   - 挿入前に `pg_advisory_xact_lock(hashtextextended(p_workspace::text, p_date - date '2000-01-01'))` で同一台帳・同日の書き込みを直列化し、GiST 同時挿入デッドロックを回避します。
4. **冪等リトライ（`Idempotency-Key`）**:
   - `(workspace_id, idempotency_key)` の部分ユニークインデックスにより、同一キー＋同一内容での再送は既存予約を安全に返却します（REST は `200` + `Idempotent-Replayed: true`）。同一キーを別条件で使い回した場合は `409 IDEMPOTENCY_CONFLICT` を返します。
   - キーが UUID の場合、`cancelToken` は `SUPABASE_SECRET_KEY` とキーから HMAC-SHA256 で導出し、再送でも同じ値を返します。作成時の応答が届かなかった予約者も、再送すれば自分でキャンセルできます。
   - キーと予約内容を知る人はトークンを取得できるため、`agent-001` のような推測できるキーの再送では返しません。
   - UUID のキーは平文では保存せず、同じ秘密鍵で導出した値を保存します。`SUPABASE_SECRET_KEY` を変更した後の再送は、変更前の予約とは一致しません。
5. **過去予約の保護**:
   - `clinic_cancel_booking` / `clinic_cancel_by_token` はクリニックのタイムゾーン上の現在時刻より前の予約に対するキャンセルを `409 PAST_BOOKING_CANCEL_FORBIDDEN` で拒否し、実績履歴を保護します。
6. **データベース権限と PII 分離**:
   - `public.clinic_bookings` は RLS 有効化＋全ロール（`service_role` 含む）のテーブル直接権限を剥奪し、`SECURITY DEFINER SET search_path = ''` の RPC 関数経由のみで操作します。
   - 公開空き確認用 `clinic_busy_slots` は `(date, start_time, end_time)` のみを返し、顧客名・連絡先・メモ・トークンハッシュは DB の外に出ません。Supabase の行数上限（`max_rows`）で予約が欠けないよう、件数と一覧を1行の JSON で返します。
   - `cancelToken` は SHA-256 ハッシュのみを保存し、平文トークンは作成時の応答と、同じ UUID キーによる再送の応答でのみ返します。

7. **匿名予約の制限（`requiredCustomerFields`）**:
   - `clinic.json` で指定した項目（`customerName` / `customerContact`）が空の予約は、REST・MCP とも DB に書き込む前に `400 VALIDATION_ERROR` で拒否します。
   - 確認するのは入力の有無だけです。連絡先が実在するか、本人のものかは検証しないため、でたらめな値を使った大量予約は防げません。不特定多数に公開する場合は、`WRITE_LIMIT` の調整に加え、Cloudflare Turnstile や WAF などの対策を検討してください。

8. **個人情報の削除（`clinic_erase_customer`）**:
   - お名前・ご連絡先・メモだけを消し、日時・メニュー・料金の記録は残します。元には戻せません。
   - これからの予約は `409 ACTIVE_BOOKING_ERASE_FORBIDDEN` で拒否します。連絡先を誤って失わないよう、先にキャンセルが必要です。
   - 期間を指定した一括削除 `clinic_erase_customers_before` は DB の所有者専用です。Worker（`service_role`）からは実行できません。

## 5. 可観測性と非同期 Webhook

- [cloudflare.config.ts](../cloudflare.config.ts) で Workers Logs と Traces を有効化し、5xx / PostgREST 障害 / Webhook 失敗時に [src/logger.ts](../src/logger.ts) が秘密情報・PII を除いた構造化 JSON を `console.error` に出力します。
- `WEBHOOK_URL` を設定すると、`booking.created` / `booking.cancelled` イベントを `ctx.waitUntil` で非同期送信します（`WEBHOOK_SECRET` 設定時は `X-Clinic-Signature: sha256=<hex>` を付与）。
