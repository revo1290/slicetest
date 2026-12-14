# Contributing to slicetest

Bug reports, feature requests, questions and documentation improvements are welcome. You do not need to submit code to contribute. **Japanese and English are both welcome.**

不具合報告、機能提案、質問、ドキュメント改善を歓迎します。コードの提供は必須ではありません。**日本語・英語どちらでも投稿できます。**

## Open an issue / Issueを投稿する

1. Search [open and closed issues](https://github.com/revo1290/slicetest/issues?q=is%3Aissue) for the same topic. 同じ内容のIssueがないか、完了済みも含めて確認してください。
2. Choose a form on [New issue](https://github.com/revo1290/slicetest/issues/new/choose):
   - **Bug report / 不具合報告**: actual vs. expected behavior, installed version, environment and reproduction steps.
   - **Feature request / 機能提案**: the use case, problem and desired outcome.
   - **Question or docs / 質問・ドキュメント**: usage questions, unclear explanations or missing examples.
3. Keep one topic per issue. A blank issue is also available if none of the forms fits. 1つのIssueにつき1つの話題を扱ってください。分類に迷う場合は空のIssueも利用できます。

For bugs, a small configuration and scenario are often enough to start. A public reproduction repository is helpful but not mandatory. If the issue is intermittent, include the frequency and conditions instead of guessing its cause.

不具合報告では、最小限の設定・シナリオがあると調査しやすくなります。公開再現リポジトリは必須ではありません。再現が不安定な場合は、原因を推測せず頻度・発生条件を記載してください。

## Before sharing / 共有前の確認

Issues and attachments are public. Remove API keys, tokens, database credentials, personal data and private URLs from configurations, logs, recordings and screenshots. Use synthetic data and placeholders. Do not post exploitable vulnerability details in a public issue.

Issueと添付資料は公開されます。設定・ログ・録画データ・画像からAPIキー、トークン、DB認証情報、個人情報、非公開URLを除去し、ダミーデータに置き換えてください。悪用可能な脆弱性の詳細は公開Issueに記載しないでください。

Follow the [security policy](SECURITY.md) to report vulnerabilities privately. The [security model](docs/security-model.md) describes the runner's host access, network behavior and files.

脆弱性は [セキュリティポリシー](SECURITY.md) に沿って非公開で報告してください。実行時のホストアクセス、通信、ファイルの扱いは [セキュリティモデル](docs/security-model.md) をご覧ください。

## Expectations / 対応について

The [code of conduct](CODE_OF_CONDUCT.md) applies to everyone participating in this project. プロジェクトへの参加には [行動規範](CODE_OF_CONDUCT.md) が適用されます。

Please keep discussions respectful and focused on reproducible behavior or concrete use cases. An issue is a starting point for discussion, not a promise of implementation or a response deadline. Maintainers may ask for more information or close duplicates with a link to the existing issue.

相手を尊重し、再現可能な動作や具体的な利用場面を中心に議論してください。Issueの受付は実装や回答期限の保証ではありません。調査のための追加情報をお願いしたり、重複Issueを既存Issueへのリンクとともに閉じたりする場合があります。

## Contributing code / コードの貢献

For a substantial change, open an issue first to discuss scope. Small fixes (a typo, a broken link, a clearer error message) can go straight to a pull request. [AGENTS.md](AGENTS.md) is the full guide to the layout, commands and conventions; it is written for coding agents and humans alike. The essentials:

### Set up

- Node.js `^22.22.0`, `^24.7.0` or `^26.0.0` (CI uses 24) and npm.
- `npm ci`, then `npm run typecheck`.
- The unit and repository tests need nothing else: `npx vitest run --project unit --project repository`.
- The integration tests and examples need a database server: Docker or Podman, PostgreSQL installed on the machine, or `SLICETEST_DATABASE_URL` pointing at a Postgres server. The full suite (`npm test`) also needs the [`atlas`](https://atlasgo.io/) CLI and a Python venv for the example app:

  ```sh
  python -m venv examples/python-api/.venv
  examples/python-api/.venv/bin/pip install "psycopg[binary]" grpcio grpcio-tools
  ```

  The MySQL, SQL Server and `containers` fixtures need a container runtime; the SQL Server image is `linux/amd64` only. The browser scenarios (`test/integration/browser.test.ts`, `examples/browser-vs-api`) need Playwright's Chromium: `npx playwright install chromium`.

### Make the change

- **Test first.** Write a test that fails for the right reason, then the smallest change that passes. A bug fix starts with a test that reproduces it. Use the smallest boundary that shows the regression; [AGENTS.md](AGENTS.md#layout) says which test directory protects what.
- **The whole change in one pull request.** Find every place the behaviour touches (callers, config keys, the YAML parser and its schema, the other database engines, Windows, the docs) and change them together.
- **Docs.** A user-visible change gets a line under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md) and an update to the page that documents it: [README.md](README.md) for the overview, or the reference page listed in [docs/README.md](docs/README.md). `test/repository/docs-links.test.ts` checks that relative links and heading anchors still resolve.
- **Public surface.** Removing or renaming an export, config key, step kind, CLI flag or MCP tool is a breaking change: see [docs/stability.md](docs/stability.md). The tests in `test/repository/` pin these; regenerate the pinned declarations with `UPDATE_API=1 npx vitest run --project repository public-api-shape` when a change is intended.
- **Windows.** No POSIX-only shell syntax in commands the package runs; process handling goes through `src/environment/app.ts`.
- **Commit messages.** Imperative, one short summary line (`Add …`, `Fix …`).

### Open the pull request

Open it against `main` and fill in the template: the problem, the change, and the commands you ran with their results. Say which suites you couldn't run (for example, no container runtime). CI runs on Linux, macOS and Windows. Releases, version bumps and npm publishing are done by the maintainer.

### Documentation-only changes

Corrections and clarifications to the docs are welcome on their own. The [docs index](docs/README.md) lists every page. Keep statements to what the code and tests show, and run `npx vitest run --project repository docs-links` after moving or renaming a heading.

### 日本語での要約

大きな変更は先にIssueで範囲をご相談ください。誤字やリンク切れなどの小さな修正は直接PRで構いません。開発環境は Node.js（`^22.22.0`、`^24.7.0`、`^26.0.0`）で `npm ci` と `npm run typecheck` を実行します。unit と repository のテストは追加の準備なしで動きます。integration テストと例には Docker・Podman、ローカルの PostgreSQL、または `SLICETEST_DATABASE_URL` が、`npm test` 全体にはさらに `atlas` CLI と Python の venv が必要です。ブラウザのシナリオには Playwright の Chromium（`npx playwright install chromium`）が必要です。

変更はテストを先に書き（不具合修正は再現テストから）、影響する箇所（設定キー、YAMLパーサーとスキーマ、他のDBエンジン、Windows、ドキュメント）をまとめて1つのPRで直してください。利用者に見える変更は `CHANGELOG.md` の `## Unreleased` と、該当する README か `docs/` のページを更新します。公開インターフェースの削除・改名は破壊的変更です（[docs/stability.md](docs/stability.md)）。PRは `main` 向けに、テンプレートに沿って課題・変更内容・実行したコマンドと結果を記載してください。詳細な規約は [AGENTS.md](AGENTS.md) にあります。リリースはメンテナーが行います。
