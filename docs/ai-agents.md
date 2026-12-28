# AI エージェント連携ガイド（MCP / OpenAPI / llms.txt）

Clinic Booking Kit は、**AI 予約アシスタント（実行時エージェント）** と **AI コーディングエージェント（カスタマイズ担当）** の両方から安全に利用できるよう設計されています。

## 1. 実行時 AI エージェント向けインターフェース

デプロイ済みサイト（またはローカルの `npm run demo`）は、以下の機械可読エンドポイントを標準提供します。

| エンドポイント | 用途 | 認証 |
| --- | --- | --- |
| `GET /llms.txt` | AI エージェント向けの発見ドキュメント・手順・エラーコード一覧 | 不要（`public` モード） |
| `GET /api/openapi.json` | OpenAPI 3.1 仕様（ChatGPT Actions / OpenAPI ツールローダー向け） | 不要（`public` モード） |
| `POST /api/mcp` | ステートレス MCP（Model Context Protocol）JSON-RPC 2.0 エンドポイント | 公開ツールは不要、管理ツールは `Authorization: Bearer` |
| `GET /api/health` | 稼働確認・認証モード・タイムゾーン確認 | 不要 |

### MCP ツール一覧（`POST /api/mcp`）

| ツール名 | 権限 | 概要 |
| --- | --- | --- |
| `get_clinic_info` | Public | 院名・タイムゾーン・受付期間・メニュー一覧（`quote` 付き）・予約時の必須項目（`requiredCustomerFields`）を取得 |
| `get_availability` | Public | 予約可能期間全体の空き枠数を **1 リクエスト** で取得（N+1 回避） |
| `get_slots` | Public | 指定日・メニューの開始時刻一覧を取得 |
| `create_booking` | Public | 予約を確定（`quote` 必須、`idempotencyKey` 推奨）。完了時に `cancelToken` を返却（UUID のキーなら再送でも同じ値） |
| `cancel_booking` | Public | `cancelToken` で未来の予約をキャンセル |
| `admin_list_bookings` | Admin (`Bearer`) | 指定日の予約台帳をページネーション付きで取得 |
| `admin_cancel_booking` | Admin (`Bearer`) | 予約 UUID を指定して未来の予約をキャンセル |
| `admin_erase_customer` | Admin (`Bearer`) | キャンセル済みか開始時刻を過ぎた予約から、お名前・ご連絡先・メモを削除（元に戻せません） |

JSON-RPC のバッチ（配列）も受け付けます。1件ずつ順に処理し、回数制限も1件ごとに数えます。リクエスト全体の上限は 4,096 バイトです。

### MCP 呼び出し例（`curl`）

```bash
# 1. ツール一覧を取得
curl -s http://127.0.0.1:5173/api/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# 2. メニューと quote を取得
curl -s http://127.0.0.1:5173/api/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_clinic_info","arguments":{}}}'

# 3. 冪等キー付きで予約を作成
curl -s http://127.0.0.1:5173/api/mcp \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc":"2.0",
    "id":3,
    "method":"tools/call",
    "params":{
      "name":"create_booking",
      "arguments":{
        "date":"2027-02-01",
        "time":"10:00",
        "serviceId":"regular",
        "quote":"[\"regular\",\"鍼灸施術\",45,5500]",
        "customerName":"山田 太郎",
        "customerContact":"taro@example.com",
        "idempotencyKey":"4b0c6f0e-6d0b-4d5e-9a51-2f8f3f0f7c11"
      }
    }
  }'
```

管理ツールを使う場合は `-H "Authorization: Bearer <ADMIN_API_TOKEN>"` を追加します。

## 2. 安全なリトライとエラーハンドリング

すべての REST エラーおよび MCP ツールエラー（`isError: true`）は、人間向けメッセージ `error` に加えて機械判定用の `code` を返します。

| `code` | HTTP | エージェントの推奨挙動 |
| --- | --- | --- |
| `VALIDATION_ERROR` | 400 | 入力が不足または不正。`requiredCustomerFields` の項目はユーザーに確認し、架空の値で埋めない |
| `QUOTE_STALE` | 409 | 料金・時間・メニュー名が変更された。`get_clinic_info` を再取得し、新しい条件をユーザーに確認してから再予約する |
| `SLOT_CONFLICT` | 409 | 他者と同時競合した。`get_slots` / `get_availability` を再取得して別時刻を提案する |
| `BOOKING_CUTOFF` | 409 | 受付締切（`leadTimeMinutes`）を過ぎている。後の時刻を提案する |
| `IDEMPOTENCY_CONFLICT` | 409 | 同じ `Idempotency-Key` を別条件で再利用した。新規予約なら新しいキーを採番する |
| `PAST_BOOKING_CANCEL_FORBIDDEN` | 409 | 開始時刻を過ぎた予約はキャンセル不可。店舗への直接連絡を案内する |
| `ALREADY_CANCELLED` | 409 | すでにキャンセル済みであることをユーザーに伝える |
| `ACTIVE_BOOKING_ERASE_FORBIDDEN` | 409 | これからの予約の個人情報は削除できない。キャンセルしてよいかを確認してから、キャンセル後に削除する |
| `RATE_LIMITED` | 429 | `Retry-After` 秒待機してから再試行する |

### 冪等性（`Idempotency-Key`）

ネットワークタイムアウト時の再試行で二重予約や誤った `SLOT_CONFLICT` を防ぐため、REST では `Idempotency-Key` ヘッダ、MCP では `idempotencyKey` 引数を必ず付与してください。同一ワークスペース・同一キー・同一条件での再送は既存予約を安全に返却します（REST では `200` + `Idempotent-Replayed: true`）。

キーには予約ごとに新しく生成したランダムな UUID を使ってください（上の例の値は使い回さないでください）。UUID なら、作成時の応答が届かなかった場合も再送で同じ `cancelToken` を受け取れます。UUID 以外のキーの再送では `cancelToken` を返しません。キーと予約内容を知る人はトークンを取得できるため、キーも秘密情報として扱ってください。

## 3. コーディングエージェントによるカスタマイズ

リポジトリルートの [AGENTS.md](../AGENTS.md) と [clinic.schema.json](../clinic.schema.json) に、アーキテクチャ境界・不変条件（排他制約、RLS、PII 非露出）・検証コマンドがまとまっています。AI コーディングエージェントに機能追加を依頼する際は「`AGENTS.md` を読んで最小変更とテストを追加し、`npm run check` を通して」と指示してください。
