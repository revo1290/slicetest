<!--
Japanese and English are both welcome. 日本語・英語どちらでも記入できます。
Development commands and conventions: AGENTS.md. 開発手順と規約は AGENTS.md を参照してください。
-->

## Problem / 課題

<!-- What is wrong or missing, and who it affects. Link the issue: "Fixes #123". -->

## Change / 変更内容

<!-- What this pull request changes, and what you considered and didn't do. -->

## Validation / 検証

<!-- The commands you ran and their results, e.g. `npm run typecheck`, `npm run test:source`, `npm run test:dist`. Say which ones you couldn't run, and why. -->

## Checklist / チェックリスト

- [ ] A test that fails without this change (a bug fix starts with one that reproduces it). / 変更前に失敗するテストを追加した
- [ ] `CHANGELOG.md` has a line under `## Unreleased` for a user-visible change. / 利用者に見える変更は CHANGELOG に記載した
- [ ] `README.md` or the page under `docs/` that describes the feature is updated. / 該当する README・docs を更新した
- [ ] A change to exports, config keys, step kinds, CLI flags or MCP tools updates `test/repository/` and says whether it can break a passing suite (see `docs/stability.md`). / 公開インターフェースの変更は互換性への影響を記載した
- [ ] The YAML parser and `schema/scenario.schema.json` (or `schema/config.schema.json`) accept the same keys. / パーサーとスキーマを揃えた
- [ ] Nothing here relies on POSIX-only shell syntax or process handling outside `src/environment/app.ts`, so Windows keeps working. / Windows でも動く
- [ ] Configs, logs and fixtures contain no real credentials, personal data or private URLs. / 認証情報・個人情報を含めていない
