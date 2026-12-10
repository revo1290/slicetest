# Getting help

Questions are answered in GitHub issues on a best-effort basis: an issue is a starting point for discussion, not a promise of a response deadline. **Japanese and English are both welcome.**

## Before asking

1. Run `npx slicetest doctor` in the project. It checks the config, the container runtime or installed PostgreSQL, the migrations, the programs the app starts, the stubs' recordings and the network settings, and says what to fix for each problem.
2. Read the output slicetest prints next to a failed scenario: the requests to the app, the stub calls no route answered (with the closest route), the database changes and the app's output. [When a scenario fails](docs/configuration.md#when-a-scenario-fails) explains each part.
3. Look up the feature in the [documentation](docs/README.md). [State between scenarios](docs/state-isolation.md) covers most "passes alone, fails with the others" problems, and [corporate networks](docs/corporate-network.md) covers proxies and company CAs.
4. Search [open and closed issues](https://github.com/revo1290/slicetest/issues?q=is%3Aissue).

## Where to ask

| You want to | Go to |
|---|---|
| Ask how to do something, or report unclear documentation | [Question or docs form](https://github.com/revo1290/slicetest/issues/new?template=03-question.yml) |
| Report something that behaves differently from the documentation | [Bug report form](https://github.com/revo1290/slicetest/issues/new?template=01-bug-report.yml) |
| Propose a feature | [Feature request form](https://github.com/revo1290/slicetest/issues/new?template=02-feature-request.yml) |
| Report a vulnerability | Privately, as described in the [security policy](SECURITY.md). Not in a public issue. |

Include the slicetest version (`npx slicetest --version`), Node.js version, operating system, database engine and container runtime, the smallest config and scenario that show the problem, and what you expected. Issues are public: remove credentials, tokens, personal data and private URLs first. [CONTRIBUTING.md](CONTRIBUTING.md) has more on what makes a report easy to act on.

## Supported versions

Before reporting a bug, check the [changelog](CHANGELOG.md) for a newer version that already fixes it. The tested combinations of Node.js, Vitest, operating systems and databases are listed in [Compatibility and releases](README.md#compatibility-and-releases); security support is in the [security policy](SECURITY.md#supported-versions).

## 日本語での問い合わせ

質問・不具合報告・機能提案は、日本語でも [Issue](https://github.com/revo1290/slicetest/issues/new/choose) から投稿できます。投稿前に `npx slicetest doctor` を実行し、[ドキュメント一覧](docs/README.md) と既存の Issue をご確認ください。バージョン、Node.js、OS、データベース、最小限の設定とシナリオを書いていただけると調査が早くなります。脆弱性は公開 Issue ではなく [セキュリティポリシー](SECURITY.md) に沿って非公開で報告してください。回答はベストエフォートで、回答期限はお約束できません。
