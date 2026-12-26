# slicetest（日本語）

[English README](README.md) · [Getting started (English)](docs/getting-started.md) · [ドキュメント一覧 (English)](docs/README.md) · [不具合報告・質問](https://github.com/revo1290/slicetest/issues/new/choose) · [貢献ガイド](CONTRIBUTING.md)

slicetest は E2E テストのツールです。アプリの言語やフレームワークは問いません。アプリを本物のプロセスとして起動し、本物の Postgres（または MySQL、SQL Server、SQLite）と、アプリが呼び出す外部サービスのスタブにつなぎ、シナリオごとにリセットします。1 つのシナリオで、HTTP レスポンス・データベースの行・外部 API への呼び出しの 3 つをまとめて確認できます。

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

DB はモックせず、アプリに何かを組み込むこともしません。アプリ側に必要なのは、ポート番号・データベース URL・外部サービスのベース URL を環境変数から読むことだけです。アプリがメモリに持つ状態は既定ではリセットしないため、設定が必要になる場合があります（[シナリオ間の状態](docs/state-isolation.md)）。ほとんどの確認にブラウザは要りません。画面の操作が必要な確認には、[`slicetest/browser`](docs/browser.md) が同じシナリオに Playwright の `page` を足します。DB とスタブは同じものを使います。

## はじめかた

```sh
npm i -D slicetest vitest   # package.json がないプロジェクト（Python、Go など）では先に npm init -y
npx slicetest init --run    # スタックを検出し、設定と最初のシナリオを書き、確認して実行
npx slicetest --watch       # あとはアプリかシナリオを編集すれば再実行
```

`npm i` が `@types/node` で `ERESOLVE` になるときは、`@types/node` を Vitest 5 が受け付ける 22 以上（24 以降を含む）にして同じコマンドで入れてください: `npm i -D @types/node@22 vitest slicetest`（`create-next-app` で作ったプロジェクトは、この記述の時点で 20 でした）。

データベースは Docker か Podman、またはマシンに入っている PostgreSQL で動きます。SQLite ならどちらも要りません。

### `init --run` がすること

次の 3 つを順に行い、利用者の対応が必要になった時点で止まります。

1. `slicetest.config.yaml`（アプリの起動方法、データベース、マイグレーション、スタブ）と `scenarios/smoke.scenario.yaml` を書き出します。`init` が推測した内容は出力と設定ファイル先頭のコメントに列挙されるので、まずそこを確認してください。
2. 実行に必要なものを確認します（`slicetest doctor`）。対象はコンテナランタイムかマシンに入っている PostgreSQL、またはデータベースサーバー、マイグレーション、アプリを起動するコマンド、仕様ファイルなどです。`✗` が出たらそこで止まり、何をすればよいかを表示します。直したら `npx slicetest` を実行してください。
3. シナリオを実行します。初回の実行が失敗しても設定ファイルは残り、原因が出力に表示されます。よくある原因は、アプリが `PORT` からポートを読んでいない（`{{app.port}}` で待ち受ける必要があります）、`ready` のパスにアプリが応答しない、マイグレーションのコマンドに別の環境変数が要る、などです。

`--run` を付けない `init` はファイルを書くだけです。残りの 2 つは `npx slicetest doctor` と `npx slicetest` で実行します。

コンテナのデータベースには Docker か Podman が必要です。コンテナランタイムがない環境（コーディングエージェントのクラウド環境、Docker のない Windows など）では、マシンに入っている PostgreSQL のバイナリからサーバーを起動します。設定は要りません。いつもそうするなら `db.server: local`（CI のジョブ全体なら `SLICETEST_DB_SERVER=local`）を指定します。root で動いているときは既存の `postgres` ユーザー（なければ `nobody`）でサーバーを起動します。詳しくは英語の [Without Docker](docs/databases.md#without-docker-postgresql-installed-on-the-machine) を見てください。SQLite なら何も要りません。既存の Postgres サーバーを使う場合は `SLICETEST_DATABASE_URL` を設定してください。

### `init` が検出するもの

`init` は次のものを認識します。

- アプリ: Node（npm / Bun / pnpm / Yarn）、Deno、Phoenix、Django、FastAPI、Flask、Rails、Laravel、Symfony、PHP、Spring Boot、ASP.NET Core、Go、Rust。FastAPI と Flask はアプリを作っている場所からモジュールを読み取ります（`flask --app main run`、`uvicorn app.main:app`）。
- 主要なマイグレーションツール: Atlas、Prisma、Alembic、Django、Rails、Laravel、Doctrine、EF Core、Ecto、Drizzle、Knex、SQL ファイル。
- SQL Server: compose の SQL Server イメージ、EF Core の `Microsoft.EntityFrameworkCore.SqlServer`、Spring の `mssql-jdbc`、`pymssql`、`mssql-django`、Laravel の `DB_CONNECTION=sqlsrv` があれば、`db.engine: mssql` を設定します。`acceptEula: true` を書くのは、compose のサービスがすでに `ACCEPT_EULA=Y` を設定しているときだけです。接続設定はフレームワークごとに書きます。Laravel は `DB_CONNECTION=sqlsrv`、SQLAlchemy は `mssql+pymssql://` または `mssql+pyodbc://`、Django は mssql-django（ODBC Driver 18 経由）です。
- SDK: Stripe、Anthropic、OpenAI、Gemini、Resend、SendGrid、Slack、GitHub、Twilio、Vercel Blob があれば、その API のホストにスタブを置きます。

実際に動かして確認しているスタックは [Compatibility](README.md#compatibility-and-releases) にあります。

## `--mutate` で確認漏れを調べる

テストが通っても、確認が足りているかは分かりません。`npx slicetest --mutate` は、通ったシナリオをもう一度ずつ、アプリのレスポンス・書き込む行・外部への呼び出しに 1 つだけバグを入れて実行し、どのシナリオも気づかなかったバグを並べます。[英語版 README](README.md) の先頭にある TypeScript のシナリオに対して実行すると、次の結果になります。

```
slicetest: the scenarios notice 5 of 9 bugs (55%). They all still pass when the app does this:

POST /polls → 201
  ✗ leaves id out of the response
    check  expect(res.json).toMatchObject({ id: 2 });
  ✗ stores another option_a, option_b in polls
    check  await expect(db).toHaveRow("polls", { option_a: "Dogs", option_b: "Cats" }, 1);
  tried in polls.scenario.ts (creating a poll stores it and notifies Slack)

slack: POST /hook
  ✗ makes the call twice
    check  expect(stub("slack")).toHaveReceivedTimes(1, "POST", "/hook");
  tried in polls.scenario.ts (creating a poll stores it and notifies Slack)
```

つまり、投票のたびに Slack へ 2 回通知するように変えても、このシナリオは通ります。1 行で書ける場合は、そのバグを捕まえる確認がそのまま貼れる形で出ます。

ソースコードを書き換えるミューテーションテストは、言語ごとのツールと、変異ごとのビルドが要ります。`--mutate` が変えるのはアプリの境界を通るデータだけなので、アプリの言語を問わず、アプリを動かしたまま試せます。上の実行は 2 秒でした。サンプルのスイートは通常 2.1 秒、`--mutate` 付きで 3.8 秒です。判定が正しいかは、サンプルアプリのソースに本物のバグを 20 個入れ、2 つのスイートで確かめました。[40 件の判定はすべて一致](examples/mutate-check/README.md)しています（小さなアプリ 1 つでの結果です）。

期待値そのものが正しいかどうかや、どのシナリオも送っていない入力でのバグは分かりません（[点数の意味](docs/guarantees.md#--mutate)、英語）。CI では `--min-score 90` のように下限を決められます。詳しくは [CLI のページ](docs/cli.md#finding-missing-checks-npx-slicetest---mutate)（英語）へ。

## なぜ使うのか、使わないほうがよい場面

ブラウザの E2E テストは利用者の操作にいちばん近い確認ですが、続けて実行するには手間がかかります。バックエンド、決まった行の入ったデータベース、アプリが呼ぶ外部サービスを用意し、毎回同じ状態から始める必要があります。1 本ごとの実行は遅く、失敗するとログとテーブルを追うことになります。この手間の大半はブラウザではなく環境にかかるものです。slicetest はこの環境（アプリの起動、ワーカーごとの DB、自分で持たない外部サービスのスタブ、シナリオ間のリセット、レスポンス・変更された行・スタブ呼び出し・アプリの出力をまとめた失敗出力）を引き受け、その上で 2 通りの書き方を用意しています。

- **HTTP シナリオ**（`slicetest` の `scenario`、または YAML）: 画面が送るはずのリクエストを送り、レスポンス・行・外部呼び出しを確かめます。確認の大半はこちらで書きます。[examples/browser-vs-api](examples/browser-vs-api/README.md) の実測では 1 シナリオ中央値 27 ms でした。
- **ブラウザシナリオ**（[`slicetest/browser`](docs/browser.md)）: Playwright の page でアプリやフロントエンドを操作し、同じ `db` と `stub` で確かめます。画面を通る主要な導線向けです。同じ実測で 1 シナリオ 162 ms、加えてファイルごとにブラウザの起動が 1 回かかりました。

ユニットテストの代わりにはなりません。slicetest はアプリをブラックボックスとして扱うので、シナリオから変えられるのはアプリのプロセスの外側（DB の行、スタブの応答、リクエスト、ページ）だけです。アプリの時計、起動時に読む機能フラグ、内部の依存は差し替えられず、トランザクションの途中で DB を失敗させることもできません。分岐の多いロジックやアプリ内部の障害は、何を差し替えるかを選べるアプリ自身の言語のユニットテストのほうが安く正確に確かめられます。アプリをプロセス内で実 DB につないで動かすフレームワークのテスト（Spring Boot と Testcontainers、Django の `TestCase`、Rails の request spec など）は、その差し替えの自由と本物の SQL を 1 つの言語の中で両立します。

| 方式 | 差し替えるもの | 得意なこと | 限界 |
|---|---|---|---|
| ユニットテスト | 選んだもの何でも | ロジック、分岐、アプリ内部の障害、時計 | 配線、本物の SQL、ビルドしたアプリは別に確かめる必要がある |
| 実 DB を使うプロセス内テスト（フレームワークのテスト機能） | DB 以外の選んだもの | 同じ差し替えの自由と本物の SQL | 1 つの言語の中だけ。起動・リセット・診断は自前 |
| slicetest の HTTP シナリオ | 自分で持たない外部サービス（スタブ）だけ | 本番と同じように起動したアプリ、その SQL と外部呼び出しを 1 シナリオで。言語を問わない | アプリの内部には手が届かない |
| slicetest のブラウザシナリオ | 同上 | 画面を通した利用者の操作を、同じ環境で | 上の実測で HTTP の約 6 倍遅い |
| 共有環境に対するブラウザ E2E | 何も差し替えない | 本物のシステム | 環境、テストデータ、不安定な外部依存、原因の特定 |

| チーム・用途 | 判断 |
|---|---|
| ブラウザ E2E が遅すぎる・不安定で回し続けられない | 確認の大半を HTTP シナリオに移し、画面は主要な導線だけに残す。どちらも slicetest の環境で動かす |
| API・DB・外部呼び出しのテスト環境がない | 小さく試すのに向く |
| 複数の言語があり、同じ方法でテストしたい | 比較的向いている |
| 失敗の調査にログと DB を追う時間がかかる | まとめた出力でどれだけ短くなるか測る価値あり |
| Spring などの統合テストがすでに安定して動いている | 置き換えは考えず、slicetest で何が増えるかを測る |
| 内部ロジックの分岐やアプリ内部の障害を網羅したい | ユニットテスト（SQL が大事なら実 DB 付き） |
| 本物の ID プロバイダや外部 API | 本物のサービスに対する確認を併用 |

英語の [README](README.md#why-and-when-not-to-use-it) に同じ内容と、他の方式との比較実測へのリンクがあります。

この README は概要と入門です。設定項目・API・各チェックの保証範囲の詳細は英語の [ドキュメント一覧](docs/README.md) にあります。

## 日々の流れ

```sh
npx slicetest --watch    # シナリオを保存するとそのファイルを、アプリのソースを保存すると全シナリオを再実行
npx slicetest --failed   # 前回失敗したシナリオだけを実行
npx slicetest polls -t 投票   # ファイル名とシナリオ名で絞り込み
```

**`--watch`** はシナリオファイルの変更に加えて、アプリ自身のソースの変更でも再実行します（言語は問いません）。対象は `app` と各 `services` の `cwd` 配下のファイルで、ビルド成果物・キャッシュ・ログ（`node_modules`、`__pycache__`、`target`、`build`、`dist`、`tmp`、`log`、`*.log`、SQLite のファイルなど）、git が無視するファイル、テストファイル、実行時に書かれるファイル（`--diagrams`、`--output-file`）は除きます。変更があると `app.build` をやり直し、アプリを起動し直してから全シナリオを実行します。ビルドが失敗している間は、古いビルドで実行せずに全シナリオがビルドの出力付きで失敗します。マイグレーションと設定ファイルの変更は再実行では反映できない（テンプレート DB は実行ごとに 1 回だけマイグレーションする）ため、その旨を表示します。`--watch` を起動し直すと反映されます。

**`--failed`** は前回の実行で失敗したシナリオだけを実行します。失敗した実行の最後には `Run only those again with: npx slicetest --failed` と表示されます。成功したシナリオは一覧から外れ、実行されなかったシナリオはそのまま残ります。アプリが起動できなかったファイルは、そのファイルの全シナリオが失敗として扱われます。

## `slicetest session`: テストを書く前にリクエストの結果を確かめる

エンドポイントを書いている途中で（人でもコーディングエージェントでも）、シナリオを書く前にリクエストが実際に何をしたかを確かめられます。`session start` は実行と同じ方法でデータベース・スタブ・`services`・アプリを起動し、アプリの準備ができた時点で戻ります。以後のリクエストはそのリクエストの間に起きたことだけを返します。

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

レポートにはレスポンスと、そのリクエストの間のデータベースの差分、スタブへの呼び出し（どのルートにも一致しなかった呼び出しは、最も近いルートと最初の違い付き）、OpenAPI の不一致、SQL（`db.queries` のとき）、メール、スタブのないホストへの呼び出し、アプリと `services` の出力、終了したプロセスが入ります。`app.idle` があればアプリの後処理を待ってから返します。`--format json` で同じ内容を JSON で出します。`session request gRPC <package.Service/Method> --json '{...}'` でアプリの gRPC API を呼ぶと、ステータスと応答メッセージが同じ形式のレポートに出ます。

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

失敗時の出力、GitHub Actions の注釈、`trace()`、シーケンス図、`session` と MCP のレポート、記録ファイルでは、認証情報を `[redacted]` にします（比較には実際の値を使います）。既定では `password`、`token`、`api_key` などの名前（`DB_PASSWORD`、`github_token` のように末尾がそれらの名前も）の値、`authorization` や `cookie` などのヘッダー、JWT、`Bearer` / `Basic`、URL 内のパスワードが対象です。追加は設定で指定します。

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

- HTTP レスポンス、実 DB の行、外部 API への呼び出しを、1 つのシナリオで確認できます。
- `npx slicetest --mutate` は、レスポンス・行・外部呼び出しにバグを 1 つずつ入れ、どのシナリオも気づかないものと、足すべき確認を示します。
- `import { scenario } from "slicetest/browser"` で Playwright の `page` が使えます。アプリか、`services` の 1 つとして起動したフロントエンド（`{{app.url}}` を受け取れます）を操作し、画面の裏で書かれた行とスタブ呼び出しを確かめます。シナリオごとに新しいブラウザコンテキストになり、失敗するとページの URL・リクエスト・コンソールエラーを表示してスクリーンショットを保存します（[Browser scenarios](docs/browser.md)、英語）。
- `db.changes()`（YAML の `changes`）は、シナリオ中に追加・更新・削除されたすべての行の差分です。想定外の書き込みも検出できます。
- スタブに提供元の OpenAPI 仕様を渡すと、仕様にない応答を返すスタブはテストを失敗させます（仕様が正しく網羅的であることが前提です）。
- `.proto` を渡したスタブは gRPC サーバーになり（`stub(name).grpc(method).reply()` / `.stream()` / `.fail()`、YAML は `stub:` + `grpc:`）、アプリ自身の gRPC API は `grpc.call()`（YAML の `grpc:` 手順）で呼べます。メッセージはどちらの向きも `.proto` と照合します。どのルートにも一致しない呼び出しは失敗し、最も近いメソッドと最初に違うフィールドを示します。最後にメソッドのカバレッジを出します（`grpc.minCoverage`）。`protobufjs` は任意の peer 依存です。
- `SLICETEST_RECORD=1` や HAR ファイルの取り込みで実サービスを一度記録すると、オフラインで再生できます。
- `npx slicetest record` が表示するプロキシ URL 経由でアプリを操作すると、その流れが YAML シナリオになります。プロキシはリクエストのパスとクエリを、録画用に起動したアプリへ転送します。
- 社内プロキシ・社内 CA・閉域網に対応しています。`HTTPS_PROXY` / `NO_PROXY`（または `network`）の上流プロキシを経由し、マシンが信頼している CA（OS の証明書ストア、`NODE_EXTRA_CA_CERTS`、JVM のトラストストアなど）をアプリの信頼設定に引き継ぎます。詳しくは [Corporate networks](docs/corporate-network.md)（英語）。
- `npx slicetest gen` は、OpenAPI 仕様に書かれた応答ごとのシナリオの雛形を作ります。
- アプリが送るメールはプロセス内の SMTP サーバーで受信します。任意のクレームでトークンを発行する OpenID 発行者と、各社の署名付き Webhook も使えます。
- Postgres / MySQL / SQL Server / SQLite で、同じシナリオと同じヘルパーが使えます。SQL Server は `db: { engine: "mssql" }` と `npm i -D mssql @testcontainers/mssqlserver` で使えます。コンテナを起動するには、[Microsoft SQL Server の EULA](https://go.microsoft.com/fwlink/?linkid=857698) を読んだうえで `acceptEula: true` を書いてください（slicetest が代わりに同意することはありません。`db.url` を使う場合は不要）。SQL を書くときのプレースホルダは `@p1`、`@p2`… です。テンプレートの複製方法やリセットの違いは英語の [SQL Server](docs/databases.md#sql-server) を見てください。Redis や MinIO なども `containers` で起動し、シナリオごとにリセットできます。
- `npx slicetest --report out/report`（Vitest では `SLICETEST_REPORT`）は、実行の終わりに `out/report/index.html` を 1 ファイルで書き出します。各シナリオのアプリとスタブへの呼び出しを時系列に並べ、本文、変更された行、失敗時のメッセージと出力まで見返せます。YAML の各手順からはソース行、DB 差分、SQL、メール、ログを確認できます。`--trace retain-on-failure` は失敗した実行だけを保持し、`slicetest show-report` で開けます。内容は `redact` を通り、外部リソースを読み込みません（[スクリーンショットと詳細](docs/api.md#html-report-of-a-run---trace-and---report)）。
- GitHub Actions では失敗した YAML の手順を PR の該当行に注釈し、ジョブサマリーに失敗の一覧と OpenAPI カバレッジを出します。設定は不要です。
- GitLab CI では `--code-quality` のレポートで、失敗を MR の該当行に表示できます。Azure Pipelines では、設定なしで失敗をファイルと行つきで記録します（[設定例](docs/cli.md#on-gitlab-ci)、英語）。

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

1. `session start` を 1 回実行します。アプリ・データベース・スタブは動いたままになります（PostgreSQL が入っていれば Docker は要りません）。
2. `session request POST /polls --json '…'` を送り、レポート全体を読みます。レスポンス、書かれた行、スタブへの呼び出し、SQL、アプリの出力が出ます。別テーブルへの余計な行、2 回呼ばれた外部サービス、同じ形の SQL の `×20` が、テストを書く前に見えます。
3. コードを直してもう一度送ります。ソースが変わるとセッションがアプリを起動し直します。
4. `session save <名前>` で保存し、期待値を要件と照らして見直してから `npx slicetest <名前>` で実行します。
5. `npx slicetest <名前> --mutate` で足りない確認を探して足します。

外から観測するので、エージェントがアプリの内部をモックして通すことはできません。ただし期待値が正しいかは保証しません（[レポートが示すもの・示さないもの](docs/guarantees.md#slicetest-session-reports)、英語）。[`examples/agent-loop`](examples/agent-loop/README.md) に、間違いを含む変更をこの手順で見つけて直す実例と、確認 1 回の所要時間（セッションのリクエストと毎回の実行、Node / Python / Spring、Docker あり／なし）の実測値があります。

スキル [`.claude/skills/slicetest-write-tests`](.claude/skills/slicetest-write-tests/SKILL.md) は、このループとシナリオの書き方を Claude Code（やスキルを読むエージェント）に教えます。プロジェクトの `.claude/skills/` にコピーしてください。CLI とスキルは MCP のツール定義よりエージェントのトークンを使わないので、こちらを主な入口にしています。

`npx slicetest mcp` は同じ操作を stdio の MCP ツール（`session_start`、`session_request`、`session_stub`、`session_make`、`session_db`、`session_reset`、`session_save`、`session_status`、`session_stop`）として出します。中身は CLI と同じコードで、返すテキストも同じです（`format: "json"` で構造化データ。`--format json` と同じ JSON で、先頭に `"schemaVersion": 1` が付き、形は `schema/session-output.schema.json` にあります）。任意の peer dependency である MCP SDK が要ります。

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
| macOS・Windows | Node 24.x とロックファイルの Vitest で型チェック、ソースのテスト（unit・integration・repository）、ビルド済みパッケージと CLI を検証。PostgreSQL はローカル起動。macOS は Homebrew の PostgreSQL 19、Windows はランナーに付属する版を使用。 |
| Linux の DB | Docker の PostgreSQL 19、MySQL 9.7（ロックファイルの `mysql2` を使用）、SQL Server 2025（ロックファイルの `mssql` を使用）、Node 組み込みの SQLite。ソースのテストは `db.url` 経由で PostgreSQL 14・15・16・17・18 に、MySQL のシナリオは MySQL 8.0・8.4 と MariaDB 10.11・11.4 に、SQL Server のシナリオは SQL Server 2022・2025 に対しても実行します。Windowsでは SQL Server 2022 Express への `db.url` 接続もCIで検証します。MariaDB をイメージから起動する経路は CI の対象外です。 |

週次 CI では最新の安定版 Node.js と最新の npm 依存関係を組み合わせて検証します。定期実行が失敗すると、同じ障害を追跡する Issue が開いていない場合に新規 Issue を作成します。対応方針と組み合わせの詳細は[英語版の互換性表](README.md#compatibility-and-releases)を参照してください。

## フィードバック

不具合報告・機能提案・質問は [Issues](https://github.com/revo1290/slicetest/issues/new/choose) で受け付けています。日本語でお気軽にどうぞ。投稿方法は [貢献ガイド](CONTRIBUTING.md) をご覧ください。

脆弱性は [セキュリティポリシー](SECURITY.md) に沿って非公開で報告してください。実行するコマンド、ファイル、通信については [セキュリティモデル](docs/security-model.md) を、参加時のルールは [行動規範](CODE_OF_CONDUCT.md) をご覧ください。
