# コントリビューションガイド

機能改善、バグ修正、予約ルール追加、ドキュメント改善を歓迎します。参加前に [行動規範](CODE_OF_CONDUCT.md) と [AGENTS.md](AGENTS.md)（設計不変条件）を確認してください。

## 相談と報告

- 不具合報告・改善提案は GitHub の Issue テンプレートから送信してください（再現手順、期待動作、実際の結果、Node.js / OS / ブラウザ環境を記載）。
- 認証・権限分離・秘密情報に関する脆弱性は、公開 Issue ではなく [SECURITY.md](SECURITY.md) の非公開報告手順を使用してください。

## ローカル環境のセットアップ

Node.js 22.19+（推奨：24 LTS）を用意し、フォークしたリポジトリを clone します。

```bash
git clone https://github.com/<YOUR_ACCOUNT>/clinic-booking-kit.git
cd clinic-booking-kit
git switch -c feat/my-change
npm ci
npm run check
```

## 実装と検証のルール

1. **テストファースト**: 予約ルールや API を変更する場合は、許可ケースと拒否ケースのテストを `tests/` に追加します。共通テストには固定のテスト設定オブジェクトを DI し、`clinic.json` を直接ミューテートしないでください。
2. **DB マイグレーション**: 適用済みマイグレーションは編集せず、`supabase/migrations/` に新しいタイムスタンプ付き SQL を追加します。RLS・権限・重複防止・冪等性・テナント分離を `tests/sql/booking.sql` と `tests/postgres.test.ts` で検証してください。
3. **REST と MCP の一貫性**: 予約操作を追加・変更する場合は、`src/worker.ts`・`src/mcp.ts`・`src/openapi.ts` が同じ `BookingServiceActions` 経由で一致する状態を保ってください。
4. **提出前チェック**:
   ```bash
   npm run format
   npm run check
   npm run test:browser
   ```
   実画面や MCP を手で試す場合は `npm run demo` で確認できます（詳細は [docs/compatibility.md](docs/compatibility.md)）。

## プルリクエスト提出前チェック

- `git diff --cached` に `.dev.vars`、API キー、認証ファイル、実際の顧客個人情報が含まれていないことを確認してください。
- PR 本文に変更理由、変更前後の挙動、実行した検証コマンド（未確認項目があれば明記）を記入してください。PR の CI はクラウド認証情報なしで実行されます。
