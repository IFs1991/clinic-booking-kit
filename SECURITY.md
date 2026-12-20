# セキュリティポリシー

認証バイパス、テナント越境、顧客 PII の公開エンドポイント露出、秘密情報の漏洩などの脆弱性を発見した場合は、公開の Issue やプルリクエストには書かず、リポジトリの **Security → Report a vulnerability（GitHub Private Vulnerability Reporting）** から非公開で報告してください。

## 報告に添える情報

- 使用バージョン（例: `v0.4.0`）またはコミット SHA
- 発生環境（ローカル体験版 `npm run demo` / `npm run dev` / 本番 Cloudflare Workers）
- 架空データで再現可能な最小手順、期待動作、実際の結果と影響範囲

**非公開報告にも、実在の顧客情報・パスワード・`ADMIN_API_TOKEN`・`SUPABASE_SECRET_KEY`・`.dev.vars`・`worker.txt` などの実認証情報は絶対に含めないでください。**

## 認証情報の漏洩が疑われる場合

- `ADMIN_API_TOKEN` を即時ローテーションし再デプロイしてください。
- `SUPABASE_SECRET_KEY` が漏洩した場合は Supabase ダッシュボードで即時失効・再発行してください。
- 講座モード（`WORKSHOP_ACCESS`）利用時の停止・再発行手順は [docs/release.md](docs/release.md) を参照してください。
