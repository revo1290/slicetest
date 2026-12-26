# slicetest documentation

[README](../README.md) · [日本語の README](../README.ja.md) · [Changelog](../CHANGELOG.md)

The [README](../README.md) says what slicetest is, when it fits and when it doesn't, and has a quick start. These pages are the reference. They ship in the npm package too, under `node_modules/slicetest/docs/`.

日本語の概要は [README.ja.md](../README.ja.md) にあります。各ページの詳細は英語です。

## Start here

| Page | What it covers |
|---|---|
| [Getting started](getting-started.md) | From a project with no slicetest in it to a scenario of your own, and the loop you work in after that |
| [Configuration and how a run works](configuration.md) | What happens once per run, per worker, per file and per scenario; what is reset; what a failure prints; `redact`; every configuration option |

## Writing scenarios

| Page | What it covers |
|---|---|
| [Browser scenarios](browser.md) | `slicetest/browser`: a Playwright `page` on the same database and stubs, a frontend among `services`, what is reset, what a failure prints, what it doesn't do |
| [TypeScript API](api.md) | `http`, forms, `db` (`make`, `changes`, `queries`), `stub`, matchers, services, containers, races, mail, auth, webhooks, asynchronous side effects, `trace()`, sequence diagrams, the HTML report, `scenario` options and tags |
| [Stubs, contracts and protocols](stubs-and-contracts.md) | OpenAPI contracts for the app and for stubs, `autoReply`, SSE, GraphQL, chaos, gRPC, hard-coded hosts, recording a real service, HAR import |
| [YAML scenarios](yaml-scenarios.md) | Scenarios as data: steps, matchers, captures, `each`, `define` and `use` |
| [Command line](cli.md) | `npx slicetest` and its flags, `--watch`, `--failed`, `--mutate` (which bugs no scenario notices), `gen`, `record`, `session`, GitHub Actions, GitLab CI, Azure Pipelines, `doctor` |
| [Using a coding agent](coding-agents.md) | The `session` loop, the Claude Code skill, the MCP server and what it lets its caller do |

## Environments and stacks

| Page | What it covers |
|---|---|
| [Databases and platforms](databases.md) | PostgreSQL without Docker, MySQL and MariaDB, SQL Server, SQLite, macOS, Linux and Windows |
| [Frameworks and hosted services](frameworks.md) | Neon and Vercel Postgres, Clerk, Spring Boot and other JVM apps, Next.js |
| [Corporate networks and closed networks](corporate-network.md) | Upstream proxies, company CAs, registry mirrors, running offline |
| [State between scenarios, and running in parallel](state-isolation.md) | What is reset and what isn't, `restart`, `reset` and `idle`, what workers share |

## What you can rely on

| Page | What it covers |
|---|---|
| [What the checks do and don't guarantee](guarantees.md) | For each check: what it catches and what it can't, with examples |
| [Security model](security-model.md) | What slicetest runs, writes and connects to, and the limits of the MCP server |
| [Stability](stability.md) | What counts as public, what may change, the deprecation policy and the tests that pin it |
| [Public API and release lifecycle](api-stability.md) | The integration surface and the release rules from 1.0 on |
| [Compatibility and releases](../README.md#compatibility-and-releases) | What CI runs, and how to verify a published release |

## Design notes

| Page | What it covers |
|---|---|
| [Oracle Database assessment](oracle-assessment.md) | Why Oracle isn't an engine yet, and what would have to be tested first |

## Project

[Contributing](../CONTRIBUTING.md) · [Support](../SUPPORT.md) · [Security policy](../SECURITY.md) · [Code of conduct](../CODE_OF_CONDUCT.md) · [Working on slicetest (AGENTS.md)](../AGENTS.md)
