# 対応環境と起動モード

## 目的に合う起動方法

| 目的 | 起動方法 | 台帳と認証 |
| --- | --- | --- |
| クラウド契約なしでローカル試用・テスト | `npm run demo` | メモリ上の PGlite。起動時にローカル用の `ADMIN_API_TOKEN` を表示。停止時に消去 |
| 実 DB（Supabase / ローカル Supabase）と接続して開発 | `npm run dev` | `.dev.vars` の接続先 Supabase に保存。`ADMIN_API_TOKEN`（または講座用 `WORKSHOP_ACCESS`）で認証 |
| 本番デプロイ | [デプロイ・運用手順](release.md) | Cloudflare Workers + Supabase PostgreSQL |

ローカルの `npm run demo` と `npm run dev` はどちらも `http://127.0.0.1:5173` を使用します。切り替える際は先に実行中のサーバーを Ctrl+C で停止してください。

`npm run demo` はループバック専用です。外部公開やトンネル経由の共有には使わず、本番構成（Cloudflare Workers + Supabase + HTTPS）を使用してください。

## 検証対象と要件

- **Node.js**: `>= 22.19.0`（推奨：Node.js 24 LTS、`.nvmrc` に記載）と npm。
- **CI 検証範囲**:
  - Windows / macOS / Ubuntu で `npm run lint`（Biome）、`npm run typecheck`、`npm test`（PGlite 結合テスト、workerd 上での外部通信テストを含む）。
  - Ubuntu 上の独立した PostgreSQL 17 コンテナで全マイグレーション、RLS/権限テスト（`tests/sql/booking.sql`）、2 セッション同時予約テスト（`tests/sql/concurrency.sh`）。
  - 配布 ZIP の整合性検証、クリーン展開後の `npm run check`、`npm run test:browser`（Headless Chrome）。
- **ブラウザ E2E テスト**: 標準パスに Chrome / Edge がない環境では環境変数 `CHROME_PATH` で実行ファイルを指定して `npm run test:browser` を実行してください。
- **タイムゾーン・ロケール・通貨**: `clinic.json` の `timezone`（IANA 形式）・`locale`・`currency` で設定可能です（初期値：`Asia/Tokyo` / `ja-JP` / `JPY`）。
- **現行スターターの範囲外（必要に応じて拡張）**: 日付をまたぐ予約枠、1 ワークスペース内の複数スタッフ・複数ベッド割り当て、オンライン決済。

## バージョン互換性

0.x 系では API や SQL 関数の互換性を段階的に改善しています。更新時は同じリリースのフロントエンド・Worker・SQL マイグレーションを組み合わせて適用し、[CHANGELOG.md](../CHANGELOG.md) と [docs/release.md](release.md) を確認してください。
