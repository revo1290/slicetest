# slicetest（日本語）

[English README](README.md) · [Getting started (English)](docs/getting-started.md) · [ドキュメント一覧 (English)](docs/README.md) · [不具合報告・質問](https://github.com/revo1290/slicetest/issues/new/choose) · [貢献ガイド](CONTRIBUTING.md)

ユニットテストと E2E テストの間を埋めるテストツールです。アプリの言語やフレームワークは問いません。

slicetest はアプリを本物のプロセスとして起動し、本物の Postgres（または MySQL、SQL Server、SQLite）と、アプリが呼び出す外部サービスのスタブにつなぎます。1 つのシナリオで、HTTP レスポンス・データベースの行・外部 API への呼び出しの 3 つをまとめて確認できます。

```yaml
# scenarios/polls.scenario.yaml
scenarios:
  - name: 投票を作ると保存され、Slack に通知される
    steps:
      - stub: slack
        on: POST /hook
        reply: { status: 200 }

      - request: POST /polls
        json: { title: 犬派か猫派か, a: 犬, b: 猫 }
        expect: { status: 201 }

      - db: polls
        expect: { rows: [{ title: 犬派か猫派か }] }

      - received: slack
        call: POST /hook
        when: { json: { text: "New poll: 犬派か猫派か" } }
```

ブラウザもモックした DB も、アプリへのフックも使いません。アプリ側に必要なのは、ポート番号・データベース URL・外部サービスのベース URL を環境変数から読むことだけです。（アプリがメモリに持つ状態だけは手当てが要る場合があります: [シナリオ間の状態](docs/state-isolation.md)）

この README は概要と入門です。設定項目・API・各チェックの保証範囲の詳細は英語の [ドキュメント一覧](docs/README.md) にあります。

## はじめかた

```sh
npm i -D slicetest vitest   # package.json がないプロジェクト（Python、Go など）では先に npm init -y
npx slicetest init --run    # スタックを検出し、設定と最初のシナリオを書き、確認して実行
npx slicetest --watch       # あとはアプリかシナリオを編集すれば再実行
```

`npm i` が `@types/node` で `ERESOLVE` になるときは、`@types/node` を Vitest 5 が受け付ける 22 以上（24 以降を含む）にして同じコマンドで入れてください: `npm i -D @types/node@22 vitest slicetest`（`create-next-app` で作ったプロジェクトは、この記述の時点で 20 でした）。

データベースは Docker か Podman、またはマシンに入っている PostgreSQL で動きます。SQLite ならどちらも要りません。

### `init --run` がすること

次の 3 つを順に行い、手当てが必要なところで止まります。

1. **ファイルを書く。** `slicetest.config.yaml`（アプリの起動方法、データベース、マイグレーション、スタブ）と `scenarios/smoke.scenario.yaml`。`init` が推測した内容は出力と設定ファイル先頭のコメントに列挙されるので、まずそこを確認してください。
2. **実行に必要なものを確認する**（`slicetest doctor`）。コンテナランタイムかマシンに入っている PostgreSQL、またはデータベースサーバー、マイグレーション、アプリを起動するコマンド、仕様ファイルなど。`✗` が出たらそこで止まり、何をすればよいかを表示します。直したら `npx slicetest` を実行してください。
3. **シナリオを実行する。** 初回の実行が失敗しても設定ファイルは残り、原因が出力に表示されます。よくある原因は、アプリが `PORT` からポートを読んでいない（`{{app.port}}` で待ち受ける必要があります）、`ready` のパスにアプリが応答しない、マイグレーションのコマンドに別の環境変数が要る、などです。

`--run` を付けない `init` はファイルを書くだけです。残りは `npx slicetest doctor` と `npx slicetest` です。

コンテナのデータベースには Docker か Podman が必要です。コンテナランタイムがない環境（コーディングエージェントのクラウド環境、Docker のない Windows など）では、マシンに入っている PostgreSQL のバイナリからサーバーを起動します。設定は要りません。いつもそうするなら `db.server: local`（CI のジョブ全体なら `SLICETEST_DB_SERVER=local`）を指定します。root で動いているときは既存の `postgres` ユーザー（なければ `nobody`）でサーバーを起動します。詳しくは英語の [Without Docker](docs/databases.md#without-docker-postgresql-installed-on-the-machine) を見てください。SQLite なら何も要りません。既存の Postgres サーバーを使う場合は `SLICETEST_DATABASE_URL` を設定してください。

### `init` が検出するもの

`init` が認識するのは Node（npm / Bun / pnpm / Yarn）、Deno、Phoenix、Django、FastAPI、Flask、Rails、Laravel、Symfony、PHP、Spring Boot、ASP.NET Core、Go、Rust と、主要なマイグレーションツール（Atlas、Prisma、Alembic、Django、Rails、Laravel、Doctrine、EF Core、Ecto、Drizzle、Knex、SQL ファイル）です。compose の SQL Server イメージ、EF Core の `Microsoft.EntityFrameworkCore.SqlServer`、Spring の `mssql-jdbc` からは `db.engine: mssql` を設定します。`pymssql`、`mssql-django`、Laravel の `DB_CONNECTION=sqlsrv` からも同じく設定します。`acceptEula: true` を書くのは、compose のサービスがすでに `ACCEPT_EULA=Y` を設定しているときだけです。接続設定はフレームワークごとに書きます。Laravel は `DB_CONNECTION=sqlsrv`、SQLAlchemy は `mssql+pymssql://` または `mssql+pyodbc://`、Django は mssql-django（ODBC Driver 18 経由）です。実際に動かして確認しているスタックは [Compatibility](README.md#compatibility-and-releases) にあります。

## 日々の流れ

```sh
npx slicetest --watch    # シナリオを保存するとそのファイルを、アプリのソースを保存すると全シナリオを再実行
npx slicetest --failed   # 前回失敗したシナリオだけを実行
npx slicetest polls -t 投票   # ファイル名とシナリオ名で絞り込み
```

**`--watch`** はシナリオファイルの変更に加えて、アプリ自身のソースの変更でも再実行します（言語は問いません）。対象は `app` と各 `services` の `cwd` 配下のファイルで、ビルド成果物・キャッシュ・ログ（`node_modules`、`__pycache__`、`target`、`build`、`dist`、`tmp`、`log`、`*.log`、SQLite のファイルなど）、git が無視するファイル、テストファイル、実行時に書かれるファイル（`--diagrams`、`--output-file`）は除きます。変更があると `app.build` をやり直し、アプリを起動し直してから全シナリオを実行します。ビルドが失敗している間は、古いビルドで実行せずに全シナリオがビルドの出力付きで失敗します。マイグレーションと設定ファイルの変更は再実行では反映できない（テンプレート DB は実行ごとに 1 回だけマイグレーションする）ため、その旨を表示します。`--watch` を起動し直すと反映されます。

**`--failed`** は前回の実行で失敗したシナリオだけを実行します。失敗した実行の最後には `Run only those again with: npx slicetest --failed` と表示されます。成功したシナリオは一覧から外れ、実行されなかったシナリオはそのまま残ります。アプリが起動できなかったファイルは、そのファイルの全シナリオが失敗として扱われます。

## テストを書く前に、変更が何をしたかを見る: `slicetest session`

エンドポイントを書いている途中で（人でもコーディングエージェントでも）、シナリオを書く前にリクエストが実際に何をしたかを確かめられます。`session start` は実行と同じ方法でデータベース・スタブ・`services`・アプリを起動し、アプリの準備ができた時点で戻ります。以後のリクエストは、そのリクエストの間に起きたことだけを返します。

```sh
npx slicetest session start
npx slicetest session request POST /polls --json '{"title":"犬か猫か","a":"犬","b":"猫"}'
```

```
POST /polls → 201 (14ms)  {"id":2}

database changes:
  polls: 1 inserted
    + {"id":2,"title":"犬か猫か","option_a":"犬","option_b":"猫"}

stub calls:
  slack: POST /hook → 200
…
```

レポートには、レスポンスと、そのリクエストの間のデータベースの差分、スタブへの呼び出し（どのルートにも一致しなかった呼び出しは、最も近いルートと最初の違い付き）、OpenAPI の不一致、SQL（`db.queries` のとき）、メール、スタブのないホストへの呼び出し、アプリと `services` の出力、終了したプロセスが入ります。`app.idle` があればアプリの後処理を待ってから返します。`--format json` で同じ内容を JSON で出します。`session request gRPC <package.Service/Method> --json '{...}'` でアプリの gRPC API を呼ぶと、ステータスと応答メッセージが同じ形式のレポートに出ます。

```sh
npx slicetest session stub slack POST /hook --status 200 --body ok   # スタブの応答を登録
npx slicetest session make polls '{"title":"お茶？"}'                 # スキーマを満たす行を作る
npx slicetest session db votes                                       # テーブルの中身（--sql も可）
npx slicetest session reset                                          # DB をシードの状態に戻し、スタブと Cookie を消す
npx slicetest session save polls-create                              # start / reset 以降の手順を scenarios/polls-create.scenario.yaml に
npx slicetest session stop
```

レポート中の認証情報は `[redacted]` になります。アプリが発行した値を次のリクエストで使うときは、書き写さずに `{{last.json.<パス>}}`（例: `-H 'Authorization: Bearer {{last.json.access_token}}'`）と書きます。`save` はこれを `capture` にします。検出した秘密値は環境変数への参照に置き換えます。ファイルのコメントとコマンド出力に載る変数名に、再実行前にテスト用の値を設定します。`env` は文字列、`envJson` は数値やオブジェクトなどをJSONとして読み取ります。リクエスト行の参照にはURLエンコード済みのパスとクエリを指定します。

アプリのソースが変わると（`--watch` と同じ判定）、次のリクエストの前に `app.build` を実行してアプリを起動し直し、レポートにそう書きます。終了したアプリも起動し直します。マイグレーションと設定ファイルの変更は `session stop` と `start` が必要で、その旨を表示します。`save` が書く期待値はアプリが返した値で、正しい値かどうかは保証しません。コミットする前に見直してください。

## シナリオが失敗したとき

失敗した手順のファイル名と行番号に加えて、そのシナリオの間に起きたことが表示されます。

```
--- slicetest ---
stub calls with no matching route:
  mail: POST /send
    closest route POST /send: json.to: expected "a@example.com", got "b@example.com"

requests to the app:
  POST /signup → 500 (14ms)  {"error":"internal"}

database changes during this scenario:
  users: 1 inserted
    + {"id":1,"email":"a@example.com","verified":false}

app output during this scenario:
TypeError: Cannot read properties of undefined (reading 'email')
-----------------
```

### 出力中の秘密情報: `redact`

失敗時の出力、GitHub Actions の注釈、`trace()`、シーケンス図、`session` と MCP のレポート、記録ファイルでは、認証情報を `[redacted]` にします（比較には実際の値を使います）。既定では `password`、`token`、`api_key` などの名前の値、`authorization` や `cookie` などのヘッダー、JWT、`Bearer` / `Basic`、URL 内のパスワードが対象です。追加は設定で指定します。

```yaml
redact:
  keys: [ssn, card_number]
  headers: [x-internal-key]
  columns: [users.email, "*.ssn"]
  patterns: ['sk_live_\w+']
# redact: false   # すべて表示する
```

名前と形で判定するため、漏れを完全には防げません（[防げないもの](docs/guarantees.md#redaction)、英語）。

どのルートにも一致しなかったスタブ呼び出しには、いちばん近いルートと最初の違い（メソッド、パス、ヘッダー、JSON のフィールドと値など）を示します。アプリの出力はそのシナリオの分だけ、データベースはリセット直後からの差分だけを表示します。

## 主な機能

- **1 シナリオで 3 つの境界を確認**: HTTP レスポンス、実 DB の行、外部 API への呼び出し。
- **`changes`（`db.changes()`）**: シナリオ中に追加・更新・削除されたすべての行の差分。想定外の書き込みも検出できます。
- **提供元の OpenAPI 仕様と照合されるスタブ**: 仕様にない応答を返すスタブはテストを失敗させます（仕様が正しく網羅的であることが前提です）。
- **gRPC**: `.proto` を渡したスタブは gRPC サーバーになり（`stub(name).grpc(method).reply()` / `.stream()` / `.fail()`、YAML は `stub:` + `grpc:`）、アプリ自身の gRPC API は `grpc.call()`（YAML の `grpc:` 手順）で呼べます。メッセージはどちらの向きも `.proto` と照合され、どのルートにも一致しない呼び出しは最も近いメソッドと最初に違うフィールド付きで失敗します。最後にメソッドのカバレッジを出します（`grpc.minCoverage`）。`protobufjs` は任意の peer 依存です。
- **実サービスを一度記録し、オフラインで再生**: `SLICETEST_RECORD=1` や HAR ファイルの取り込み。
- **`npx slicetest record`**: 表示されたプロキシ URL 経由でアプリを操作すると、その流れが YAML シナリオになります。プロキシはリクエストのパスとクエリを、録画用に起動したアプリへ転送します。
- **社内プロキシ・社内 CA・閉域網**: `HTTPS_PROXY` / `NO_PROXY`（または `network`）の上流プロキシを経由し、マシンが信頼している CA（OS の証明書ストア、`NODE_EXTRA_CA_CERTS`、JVM のトラストストアなど）をアプリの信頼設定に引き継ぎます。詳しくは [Corporate networks](docs/corporate-network.md)（英語）。
- **`npx slicetest gen`**: OpenAPI 仕様に書かれた応答ごとのシナリオの雛形。
- **メール・認証・Webhook**: アプリが送る SMTP をプロセス内で受信、任意のクレームでトークンを発行する OpenID 発行者、各社の署名付き Webhook。
- **Postgres / MySQL / SQL Server / SQLite** で同じシナリオと同じヘルパー。SQL Server は `db: { engine: "mssql" }` と `npm i -D mssql @testcontainers/mssqlserver` で使えます。コンテナを起動するには、[Microsoft SQL Server の EULA](https://go.microsoft.com/fwlink/?linkid=857698) を読んだうえで `acceptEula: true` を書いてください（slicetest が代わりに同意することはありません。`db.url` を使う場合は不要）。SQL を書くときのプレースホルダは `@p1`、`@p2`… です。テンプレートの複製方法やリセットの違いは英語の [SQL Server](docs/databases.md#sql-server) を見てください。Redis や MinIO なども `containers` で起動し、シナリオごとにリセットできます。
- **HTML レポート**: `npx slicetest --report out/report`（Vitest では `SLICETEST_REPORT`）で、実行の終わりに `out/report/index.html` を 1 ファイルで書き出します。各シナリオのアプリとスタブへの呼び出しを時系列に並べ、本文、変更された行、失敗時のメッセージと出力まで見返せます。YAMLの各手順からソース行、DB差分、SQL、メール、ログを確認できます。`--trace retain-on-failure` は失敗した実行だけを保持し、`slicetest show-report` で開けます。内容は `redact` を通り、外部リソースを読み込みません。[スクリーンショットと詳細](docs/api.md#html-report-of-a-run---trace-and---report)
- **GitHub Actions**: 失敗した YAML の手順を PR の該当行に注釈し、ジョブサマリーに失敗の一覧と OpenAPI カバレッジを出します。設定は不要です。

`openapi.minCoverage` と `grpc.minCoverage` は全件実行に適用されます。対象の呼び出しがゼロなら 0% として扱い、丸め前の割合で判定します。正の閾値を指定した全件実行で仕様を取得できないなど、カバレッジを計算できない場合も失敗します。

各機能の書き方は [TypeScript API](docs/api.md)、[YAML シナリオ](docs/yaml-scenarios.md)、[CLI](docs/cli.md)（いずれも英語）を、何を保証し何を保証しないかは [docs/guarantees.md](docs/guarantees.md) を参照してください。公開 API の範囲、CLI の終了コード、非推奨の扱いは [docs/stability.md](docs/stability.md)（英語）にあります。

## TypeScript で書く場合

YAML の代わりに Vitest のテストとして書くこともできます。`vitest.config.ts` に `slicetest()` を加えると、同じ `slicetest.config.yaml` を読みます。

```ts
import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("投票を作ると保存され、Slack に通知される", async ({ http, db, stub }) => {
  stub("slack").on("POST", "/hook").reply(200, "ok");

  const res = await http.post("/polls", { title: "犬派か猫派か", a: "犬", b: "猫" });

  expect(res).toHaveStatus(201);
  await expect(db).toHaveRow("polls", { title: "犬派か猫派か" });
  expect(stub("slack")).toHaveReceived("POST", "/hook", { json: { text: "New poll: 犬派か猫派か" } });
});
```

## コーディングエージェントと使う

バックエンドを変更するエージェントが、ブラウザで画面を確かめるのと同じように、変更を動かして何が起きたかを見られます。手順は上の `slicetest session` です。

1. `session start` を 1 回。アプリ・データベース・スタブは動いたままになります（PostgreSQL が入っていれば Docker は要りません）。
2. `session request POST /polls --json '…'` を送り、レポート全体を読む。レスポンス、書かれた行、スタブへの呼び出し、SQL、アプリの出力。別テーブルへの余計な行、2 回呼ばれた外部サービス、同じ形の SQL の `×20` が、テストを書く前に見えます。
3. コードを直してもう一度送る。ソースが変わるとセッションがアプリを起動し直します。
4. `session save <名前>` で保存し、期待値を要件と照らして見直してから `npx slicetest <名前>` で実行する。

外から観測するので、エージェントがアプリの内部をモックして通すことはできません。ただし期待値が正しいかは保証しません（[レポートが示すもの・示さないもの](docs/guarantees.md#slicetest-session-reports)、英語）。[`examples/agent-loop`](examples/agent-loop/README.md) に、間違いを含む変更をこの手順で見つけて直す実例と、確認 1 回の所要時間（セッションのリクエストと毎回の実行、Node / Python / Spring、Docker あり／なし）の実測値があります。

**スキル**: [`.claude/skills/slicetest-write-tests`](.claude/skills/slicetest-write-tests/SKILL.md) は、このループとシナリオの書き方を Claude Code（やスキルを読むエージェント）に教えます。プロジェクトの `.claude/skills/` にコピーしてください。CLI とスキルは MCP のツール定義よりエージェントのトークンを使わないので、こちらを主な入口にしています。

**MCP**: `npx slicetest mcp` は同じ操作を stdio の MCP ツール（`session_start`、`session_request`、`session_stub`、`session_make`、`session_db`、`session_reset`、`session_save`、`session_status`、`session_stop`）として出します。中身は CLI と同じコードで、返すテキストも同じです（`format: "json"` で構造化データ。`--format json` と同じ JSON で、先頭に `"schemaVersion": 1` が付き、形は `schema/session-output.schema.json` にあります）。任意の peer dependency である MCP SDK が要ります。

```sh
npm i -D @modelcontextprotocol/sdk
claude mcp add slicetest -- npx slicetest mcp      # Claude Code。プロジェクトのディレクトリで
```

MCP の呼び出し元は、端末の前の人より信頼度が低いものとして扱います。`session_db` の `sql` は読み取り専用のクエリ 1 文だけです（`--sql off` で SQL を無効化、`--sql write` で書き込みを許可）。`session_save` はプロジェクト内の `*.scenario.yaml` にしか書きません。引数はツールのスキーマで検証し、長い応答は途中を省きます。詳しくは [セキュリティモデル](docs/security-model.md#the-mcp-server)（英語）。

JSON で設定するクライアントでは `{ "mcpServers": { "slicetest": { "command": "npx", "args": ["slicetest", "mcp"] } } }` です。サーバーはクライアントが起動したディレクトリの `slicetest.config.yaml`（または `--config`）を使います。MCP クライアントは環境変数の一部だけを渡してサーバーを起動することがある（SDK のクライアントは `PATH`、`HOME` など数個だけ）ので、`SLICETEST_DB_SERVER` や `SLICETEST_DATABASE_URL` はクライアントの `env` 設定（`claude mcp add -e SLICETEST_DB_SERVER=local slicetest -- npx slicetest mcp`）か、設定ファイル（`db.server`、`db.url`）で渡してください。

## 対応環境

| 対象 | push・プルリクエストでの検証 |
|---|---|
| Node.js | Linux で 22.22.0、24.7.0、26.0.0。利用時は対象メジャーの最新パッチを推奨。 |
| Vitest | Linux で 4.1.12、5.0.3、最新の 5.x。Vitest 4 で TypeScript のマッチャーを使う場合は `skipLibCheck: true` が必要。 |
| macOS・Windows | Node 24.x とロックファイルの Vitest でユニットテストとビルド済みパッケージ・CLI を検証。PostgreSQL はローカル起動。macOS は Homebrew の PostgreSQL 19、Windows はランナーに付属する版を使用。 |
| Linux の DB | Docker の PostgreSQL 19、MySQL 9.7（ロックファイルの `mysql2` を使用）、SQL Server 2025（ロックファイルの `mssql` を使用）、Node 組み込みの SQLite。ソースのテストは `db.url` 経由で PostgreSQL 14・15・16・17・18 に、MySQL のシナリオは MySQL 8.0・8.4 と MariaDB 10.11・11.4 に、SQL Server のシナリオは SQL Server 2022・2025 に対しても実行します。Windowsでは SQL Server 2022 Express への `db.url` 接続もCIで検証します。MariaDB をイメージから起動する経路は CI の対象外です。 |

週次 CI では最新の安定版 Node.js と最新の npm 依存関係を組み合わせて検証します。定期実行が失敗すると、同じ障害を追跡する Issue が開いていない場合に新規 Issue を作成します。対応方針と組み合わせの詳細は[英語版の互換性表](README.md#compatibility-and-releases)を参照してください。

## フィードバック

不具合報告・機能提案・質問は [Issues](https://github.com/revo1290/slicetest/issues/new/choose) で受け付けています。日本語でお気軽にどうぞ。投稿方法は [貢献ガイド](CONTRIBUTING.md) をご覧ください。

脆弱性は [セキュリティポリシー](SECURITY.md) に沿って非公開で報告してください。実行するコマンド、ファイル、通信については [セキュリティモデル](docs/security-model.md) を、参加時のルールは [行動規範](CODE_OF_CONDUCT.md) をご覧ください。
