# 変更の進め方

教材の説明の修正、再現テストの追加、画面の改善も歓迎します。最初に[参加するときの約束](CODE_OF_CONDUCT.md)を確認してください。

## 相談と報告

- 通常の不具合や改善案は [Issue フォーム](https://github.com/IFs1991/clinic-booking-kit/issues/new/choose)から送れます。架空の設定、再現手順、期待した結果、実際の結果、OS・ブラウザ・Node.js のバージョンを添えてください。
- 認証、別の席の台帳、秘密情報に関する問題は[非公開の報告手順](SECURITY.md)を使ってください。公開の Issue や PR に詳細を書かないでください。

## 自分のPCで準備する

Node.js 24 系を用意します。外部からの参加は GitHub でこのリポジトリをフォークし、自分のフォークの URL を使って clone します。次の `YOUR_ACCOUNT` を自身のアカウント名に置き換えてください。

```powershell
git clone https://github.com/YOUR_ACCOUNT/clinic-booking-kit.git
Set-Location clinic-booking-kit
git switch -c workshop/my-clinic
npm ci
npm test
```

## 実装と検証

1. 変更する予約ルールを一つ選び、許可する例と断る例のテストを追加します。共通テストは固定の設定、配布設定の検証には実際の `clinic.json` を使います。
2. DB の変更は `supabase/migrations` に新しい SQL を追加します。別の受講者の予約が見えず取り消せないこと、別の台帳では同じ時間を予約できること、同じ台帳での重複防止と取り消し後の再予約をテストします。
3. 新しいファイルは文書を含めて [配布対象の一覧](scripts/package.ts)にも登録してください。追跡ファイルと一覧が異なると ZIP の生成が止まります。各ファイルの内容はコミット前に必ず確認してください。
4. `npm run check` と `npm run test:browser` を実行します。画面を手で試す場合は `npm run demo` で起動できます。[対応環境](docs/対応環境.md)も参照してください。

## プルリクエストを送る

1. `git status --short` と `git diff` で対象を確認し、変更したファイルだけをステージします。`git diff --cached` に認証ファイル、秘密鍵、DB の内容、個人情報、`.dev.vars` が含まれていないことを確認してコミットします。
2. `git remote -v` で自分のフォークを確認し、`git push -u origin workshop/my-clinic` で作業ブランチを送ります。
3. GitHub で `IFs1991/clinic-booking-kit` の `main` 宛てにプルリクエストを開き、理由、変更前後の動作、検証結果を記入します。実行できなかった検証も記載してください。PR の CI にクラウドの認証情報は不要です。
