# 講師向けのセットアップと配布手順

本リポジトリの [GitHub Actions](../.github/workflows/check.yml) は、手元での検証、公開URLを持つ講座用デモのデプロイ、教材ZIPの配布を分けて扱います。講座用デモと受講者が改造する個別環境には、別々の練習用Supabaseプロジェクトを使います。

## v0.2.0から移行する場合

**授業時間外に更新してください。** 新しいマイグレーションでテーブルの直接操作を止めるため、旧Workerは台帳を読み書きできなくなります。旧版の予約はDBに残りますが、新しい講座の台帳には表示されません。

1. 下の手順で受講者の認証情報を発行し、`WORKSHOP_ACCESS` を登録します。
2. DBに [台帳を分離するマイグレーション](../supabase/migrations/20261219010000_workshop_scope.sql) を適用し、v0.3.0のWorkerをデプロイします。自動デプロイでは同じジョブで順に実行します。
3. 別の認証情報で台帳が分かれていることを確認します。旧版の `WORKSHOP_PASSWORD` は使えないので、GitHubやCloudflare、ローカルの設定に残っていれば削除してください。

## 1. 接続先を決める

- 空の練習用Supabaseプロジェクトを作成します。Data APIを有効にし、`public` スキーマを対象にします。標準URL `https://<20文字のproject ref>.supabase.co` を使います。
- Cloudflareは、講座用に使えるアカウントと Workers の配信先を用意します。既存のWorkerと重ならない名前を [cloudflare.config.ts](../cloudflare.config.ts) の `worker.name` に指定します。初期値は `clinic-booking-kit` です。
- `git clone` した場合は通常、取得元が `origin` になります。ブランチやタグを送る前に `git remote -v` で対象を確認してください。配布ZIPには Git 履歴もリモート設定も含まれません。自分の環境で自動デプロイを試す場合は、自分のフォークで設定します。

## 2. 初回のDB設定

**GitHubで自動デプロイする場合**は、次の設定を終えてから既定ブランチにpushします。ワークフローが適用履歴を確認して、未適用のSQLを実行します。

**手元で先に動かす場合**は、Node.js 24と `npm ci` の実行後、Supabase CLIにログインします。以下の `YOUR_PROJECT_REF` は、練習用プロジェクトの実際のIDに置き換えます。

```sh
npx supabase login
npx supabase db push --remote=YOUR_PROJECT_REF --dry-run --skip-vault
npx supabase db push --remote=YOUR_PROJECT_REF --skip-vault
```

表示された接続先と変更内容を確認して進めます。新規DBでは [テーブル作成](../supabase/migrations/20261219000000_create_clinic_bookings.sql) と [台帳の分離](../supabase/migrations/20261219010000_workshop_scope.sql) までを順に適用します。別途SQLエディタで同じファイルを実行すると、CLIの適用履歴とずれるため注意してください。

## 3. 受講者の認証情報を発行する

Node.js 24系と `npm ci` の準備ができたPCで、教材のルートから実行します。

```sh
npm run seats -- 10 24
```

引数は人数と発行からの有効時間です。省略時は10人、24時間。自分用には `npm run seats -- 1 24` が使えます。発行のたびにホームディレクトリの `clinic-booking-access/` の下に新しいフォルダができます。

| ファイル | 扱い方 |
| --- | --- |
| `worker.txt` | 講師専用。1行のJSONを `WORKSHOP_ACCESS` に設定する。受講者には渡さない |
| `seat001.txt`、`seat002.txt` など | 1人分のBasic認証用ユーザー名とパスワード。講座用のHTTPS URLと本人分のファイルだけを、個別の非公開経路で渡す |

発行先のフォルダはGitに含めず、画面共有やAIへの貼り付けを避けます。ローカルでは [設定例](../.dev.vars.example) を `.dev.vars` にコピーし、`WORKSHOP_ACCESS='<worker.txtの1行のJSON>'` の形で設定します。GitHub Secretsには外側のシングルクォートを付けず、JSONだけを登録します。

### 停止・期限切れ・再発行

- 1人だけ停止する場合は、現在の `WORKSHOP_ACCESS` のJSONで、停止する番号を `disabled` 配列に追加します。例として `"disabled":[2]` は `seat002` を停止します。既存の停止番号も残し、ほかの項目を保ったまま再デプロイします。手元では設定を更新後に開発サーバーを再起動します。
- 期限が切れると、画面とAPIの新しいリクエストは拒否されます。DBの行は自動削除されません。すでに表示された台帳はブラウザを閉じるまで残る場合があります。
- 新たに発行した `worker.txt` を反映すると、全員の認証情報が切り替わります。同じ席番号でも過去の台帳にはアクセスできません。ログインし直すときは、以前のプライベートウィンドウをすべて閉じてから新しいものを開きます。

## 4. GitHubの設定

GitHub Actionsを有効にし、Environment `workshop` を作成します。デプロイ可能なブランチを既定ブランチに限定します。最初はリポジトリ変数 `ENABLE_WORKSHOP_DEPLOY` を未設定にして、CIの成功を先に確認できます。

| 設定場所 | 名前 | 値・用途 |
| --- | --- | --- |
| workshop の Variables | `SUPABASE_PROJECT_REF` | 講座用プロジェクトID。WorkerのURL設定にも同じIDを使う |
| workshop の Variables | `CLOUDFLARE_ACCOUNT_ID` | 講座用アカウントの32桁のID |
| workshop の Secrets | `SUPABASE_ACCESS_TOKEN` | マイグレーションを実行できるSupabase CLI用のトークン |
| workshop の Secrets | `SUPABASE_SECRET_KEY` | 同じプロジェクトの `sb_secret_` から始まるData API用のシークレットキー |
| workshop の Secrets | `CLOUDFLARE_API_TOKEN` | 対象アカウントのWorkersをデプロイできるトークン |
| workshop の Secrets | `WORKSHOP_ACCESS` | 今回発行した `worker.txt` の1行のJSON |
| Repository の Variables | `ENABLE_WORKSHOP_DEPLOY` | 自動デプロイを開始するときに `true` を設定 |

最後のフラグだけはジョブ開始前に参照するため、リポジトリレベルに設定します。設定しても過去のpushは再実行されません。次回の既定ブランチへのpushで反映します。Cloudflareに送る値は、プロジェクトURL、Data APIのシークレットキー、講座の認証設定の3つです。

**Secretsを更新しただけでは稼働中のWorkerには反映されません。** 既定ブランチへのpushでデプロイを実行し、反映を確認してください。

## 5. いつ何が動くか

| 操作 | 結果 |
| --- | --- |
| ブランチにpush、PR、手動の Run workflow | 3 OSの型検査とテスト、独立したPostgreSQL 17のSQL検証、教材ZIP作成、展開後の再テスト、Chromeでの画面検証、Workersビルド・dry-run |
| 既定ブランチにpushし、自動デプロイが有効 | 上記が全て成功したら、最新コミットと設定を照合。Supabaseの変更を事前確認・適用し、検証済みのWorkersビルドを配備 |
| 既定ブランチの履歴上にあるコミットの `vX.Y.Z` タグをpush | タグと `package.json` のバージョン一致を検査し、ZIPとSHA-256をGitHub Releasesに登録。クラウドへの再デプロイは行わない |

PRは本番用の認証情報を必要としません。手動実行はテスト専用です。CDを止めるには、リポジトリ変数を `false` にします。すでに動いているジョブには遡及しません。講座で使う前に、ログイン、予約の確定、別タブとの衝突、台帳への反映、キャンセルと再予約を架空データで確認します。

## 6. 教材を再配布する

Git履歴のある作業フォルダで `npm run package:zip` を実行すると、最後にコミットした版から `dist/` にZIPとSHA-256を作ります。配布対象は [scripts/package.ts](../scripts/package.ts) で管理します。新規ソースを加えたら一覧も更新し、秘密情報を含むファイルを追跡しないでください。GitHub標準のソースアーカイブには追跡ファイルが含まれるため、コミット前の確認も必要です。

配布する版では `package.json` と `package-lock.json` のバージョンをそろえてコミットし、CIを確認してから対応するタグだけをpushします。例として、ローカルに `v0.3.0` が存在し、リモートの既定ブランチに対象コミットを反映した後は `git push origin v0.3.0` で配布できます。GitHubのリポジトリが非公開なら、受講者が取得できるか事前に確認してください。

## 7. 失敗した場合

- **DBの事前確認・適用で失敗**した場合、その実行でWorkerは更新されません。対象ref、トークン、適用履歴を確認します。
- **DBの更新後にWorkersの配備で失敗**した場合、DB変更は適用済みの可能性があります。適用履歴を確認し、新しいDBに対応したWorkerの配備を再試行します。
- **デプロイ後に不具合**が出た場合、自動デプロイを止め、現在のDBと認証情報に対応したWorkerで修正します。旧版の共通認証には戻さないでください。DBは必要に応じて新しい修正マイグレーションを追加します。共有DBのリセットや適用済みファイルの書き換えは避けます。
- **タグとバージョンが違う**場合、リリースは作成されません。配布済みのタグを移動せず、新しい版を用意します。

## 参考資料

- [Supabase CLI のv3への移行](https://supabase.com/changelog/supabase-cli-v3)
- [Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys)
- [Cloudflare CLI の CI 設定](https://developers.cloudflare.com/cf/ci/)
- [GitHub CLI のリリース作成](https://cli.github.com/manual/gh_release_create)
