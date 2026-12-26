// README's "Verifying a release" relies on these: an Action back on a tag, or id-token on a job that runs
// dependencies' code, would break it without failing CI.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { parse } from "yaml";
import { mssqlEngine } from "../../src/database/drivers/mssql.js";
import { repoRoot } from "../support/paths.js";

const root = repoRoot;
const workflowsDir = path.join(root, ".github/workflows");
const workflowFiles = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
type Job = {
  "runs-on"?: string;
  env?: Record<string, string>;
  strategy?: { matrix?: { include?: Array<{ node: string; vitest?: string }> } };
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string> | string;
  steps: Step[];
};
type Workflow = { on: Record<string, unknown>; permissions?: Record<string, string> | string; jobs: Record<string, Job> };
const workflow = (file: string) => parse(read(`.github/workflows/${file}`)) as Workflow;
const runs = (job: Job) => job.steps.map((s) => s.run ?? "").join("\n");

test("the expected workflows exist", () => {
  expect(workflowFiles.sort()).toEqual(["ci.yml", "codeql.yml", "compatibility.yml", "performance.yml", "release.yml", "rerun-unstarted.yml", "scorecard.yml"]);
});

describe.each(workflowFiles)("%s", (file) => {
  const text = read(`.github/workflows/${file}`);

  test("pins every external Action to a commit SHA, with the version in a comment", () => {
    // It has a token that writes and runs after a fork's pull request: no Action, no checkout.
    if (file === "rerun-unstarted.yml") return expect(text).not.toMatch(/^\s*(?:-\s+)?uses:/m);
    const uses = [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(.+)$/gm)].map((m) => m[1]!.trim());
    expect(uses.length).toBeGreaterThan(0);
    // Dependabot updates the SHA and the comment together only when the comment names the version.
    const unpinned = uses.filter((u) => !u.startsWith("./") && !/^[\w.-]+\/[\w.\/-]+@[0-9a-f]{40} # v?\d+(\.\d+)*$/.test(u));
    expect(unpinned).toEqual([]);
  });

  test("grants only read access at the top level", () => {
    const { permissions } = workflow(file);
    expect(permissions === "read-all" || (typeof permissions === "object" && Object.values(permissions).every((v) => v === "read"))).toBe(true);
  });
});

describe("compatibility", () => {
  test("Linux CI exercises the declared Node and Vitest minimums and the newest supported Vitest", () => {
    const linux = workflow("ci.yml").jobs.linux!;
    const matrix = linux.strategy?.matrix?.include ?? [];
    const pkg = JSON.parse(read("package.json"));
    const lock = JSON.parse(read("package-lock.json")).packages[""];
    const nodeMinimums = [...new Set(matrix.map((entry) => entry.node))];
    expect(nodeMinimums).toEqual(["22.22.0", "24.7.0", "26.0.0"]);
    expect(pkg.engines.node).toBe(nodeMinimums.map((node) => `^${node}`).join(" || "));
    expect(pkg.peerDependencies.vitest).toBe("^4.1.12 || ^5.0.3");
    expect(matrix.map((entry) => entry.vitest)).toEqual(expect.arrayContaining(["4.1.12", "5.0.3", "5"]));
    expect(lock.engines).toEqual(pkg.engines);
    expect(lock.peerDependencies.vitest).toBe(pkg.peerDependencies.vitest);
    expect(linux.steps.find((step) => step.uses?.startsWith("actions/setup-node@"))?.with?.["node-version"]).toBe("${{ matrix.node }}");
    const commands = ["npm install --global npm@11.21.3", "npm ci", "npm run typecheck", "npm run build",
      'npm install --no-save "vitest@$VITEST_VERSION"', "npm test", "npm run test:dist:built"];
    const actual = linux.steps.map((step) => step.run).filter((command) => command && commands.includes(command));
    expect(actual).toEqual(commands);
  });

  test("macOS exercises the built package against Homebrew PostgreSQL in local mode", () => {
    const macos = workflow("ci.yml").jobs.macos!;
    expect(macos["runs-on"]).toBe("macos-latest");
    expect(macos.env?.SLICETEST_DB_SERVER).toBe("local");
    expect(runs(macos)).toContain("brew install postgresql@19");
    expect(runs(macos)).toContain("npm run test:source");
    expect(runs(macos)).toContain("npm run test:dist");
  });

  test("the supported PostgreSQL majors run the source tests through db.url", () => {
    const postgres = workflow("ci.yml").jobs.postgres as Job & {
      strategy: { matrix: { postgres: string[] } };
      services: Record<string, { image: string; env: Record<string, string> }>;
    };
    expect(postgres.strategy.matrix.postgres).toEqual(["14", "15", "16", "17", "18"]);
    expect(postgres.services.postgres!.image).toBe("postgres:${{ matrix.postgres }}-alpine");
    expect(postgres.env?.SLICETEST_DATABASE_URL).toBe(`postgres://postgres:${postgres.services.postgres!.env.POSTGRES_PASSWORD}@127.0.0.1:5432/postgres`);
    expect(runs(postgres)).toContain("npm run test:source");
    const steps = postgres.steps.map((s) => s.run);
    const pull = steps.indexOf(`docker pull ${mssqlEngine.defaultImage}`);
    expect(pull).toBeGreaterThanOrEqual(0);
    expect(pull).toBeLessThan(steps.indexOf("npm run test:source"));
  });

  test("MariaDB's long-term series run the MySQL fixture through db.url", () => {
    const mariadb = workflow("ci.yml").jobs.mariadb as Job & {
      strategy: { matrix: { mariadb: string[] } };
      services: Record<string, { image: string; env: Record<string, string> }>;
    };
    expect(mariadb.strategy.matrix.mariadb).toEqual(["10.11", "11.4"]);
    expect(mariadb.services.mariadb!.image).toBe("mariadb:${{ matrix.mariadb }}");
    expect(mariadb.env?.SLICETEST_DATABASE_URL).toBe(`mysql://root:${mariadb.services.mariadb!.env.MARIADB_ROOT_PASSWORD}@127.0.0.1:3306`);
    expect(runs(mariadb)).toContain("npx vitest run --project mysql");
    expect(runs(mariadb)).toContain("npx vitest run --project integration test/integration/mysql-reset.test.ts");
  });

  test("SQL Server 2022 and 2025 run the SQL Server fixture and driver test through db.url", () => {
    const sqlserver = workflow("ci.yml").jobs.sqlserver as Job & {
      strategy: { matrix: { sqlserver: string[] } };
      services: Record<string, { image: string; env: Record<string, string> }>;
    };
    expect(sqlserver.strategy.matrix.sqlserver).toEqual(["2022", "2025"]);
    expect(sqlserver.services.sqlserver!.image).toBe("mcr.microsoft.com/mssql/server:${{ matrix.sqlserver }}-latest");
    expect(sqlserver.env?.SLICETEST_DATABASE_URL).toBe(`sqlserver://sa:${sqlserver.services.sqlserver!.env.MSSQL_SA_PASSWORD}@127.0.0.1:1433`);
    expect(runs(sqlserver)).toContain("npx vitest run --project mssql");
    expect(runs(sqlserver)).toContain("npx vitest run --project integration test/integration/mssql-driver.test.ts");
  });

  test("the weekly workflow tests fresh dependencies and isolates issue write access", () => {
    const weekly = workflow("compatibility.yml");
    expect(weekly.on.schedule).toEqual([{ cron: "23 19 * * 1" }]);
    expect(weekly.on).toHaveProperty("workflow_dispatch");
    expect(weekly.on.push).toEqual({ paths: [".github/workflows/compatibility.yml"] });
    const { latest, notify } = weekly.jobs;
    expect(runs(latest!)).toContain("https://nodejs.org/dist/index.json");
    expect(runs(latest!)).toContain("npm install --no-save --package-lock=false");
    expect(runs(latest!)).toContain("npm test");
    expect(runs(latest!)).toContain("npm run test:dist");
    expect(latest!.permissions).toBeUndefined();
    expect(notify!.permissions).toEqual({ issues: "write" });
    expect(notify!.needs).toBe("latest");
    expect(notify!.if).toContain("github.event_name == 'schedule'");
    expect(notify!.if).toContain("needs.latest.result == 'failure'");
    expect(runs(notify!)).toContain("gh issue list");
    expect(runs(notify!)).toContain("gh issue create");
    expect(notify!.steps.every((step) => !step.uses)).toBe(true);
  });
});

test("CI runs once per change: on pull requests and on main, with a pull request's older run ended", () => {
  const ci = workflow("ci.yml") as Workflow & { concurrency: { group: string; "cancel-in-progress": boolean } };
  expect(ci.on).toEqual({ push: { branches: ["main"] }, pull_request: null, workflow_dispatch: null });
  expect(ci.concurrency).toEqual({ group: "ci-${{ github.event.pull_request.number || github.run_id }}", "cancel-in-progress": true });
});

// The step's jq runs for real: whether it picks the right jobs is the point.
describe.skipIf(process.platform === "win32" || spawnSync("jq", ["--version"]).status !== 0)("rerun-unstarted.yml", () => {
  const rerun = (jobs: object[]) => {
    const dir = mkdtempSync(path.join(tmpdir(), "slicetest-rerun-"));
    try {
      writeFileSync(path.join(dir, "jobs.json"), JSON.stringify({ jobs }));
      writeFileSync(path.join(dir, "gh"), `#!/bin/sh
if [ "$2" = "--method" ]; then echo "$*"; else jq -r "$4" "$JOBS"; fi\n`, { mode: 0o755 });
      const result = spawnSync("bash", ["-e", "-c", runs(workflow("rerun-unstarted.yml").jobs.rerun!)], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, JOBS: path.join(dir, "jobs.json"), GITHUB_REPOSITORY: "revo1290/slicetest", RUN_ID: "7" },
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const passed = { id: 1, conclusion: "success", runner_id: 5, steps: [{}] };
  const failed = { id: 2, conclusion: "failure", runner_id: 6, steps: [{}] };
  const stopped = { id: 3, conclusion: "cancelled", runner_id: 8, steps: [{}] };
  const unstarted = (id: number) => ({ id, conclusion: "cancelled", runner_id: 0, steps: [] });

  test("starts a job that never got a runner again, one per attempt", () => {
    expect(rerun([passed, unstarted(4), unstarted(5)])).toBe("api --method POST repos/revo1290/slicetest/actions/jobs/4/rerun");
  });

  test("leaves jobs that ran alone, whether they failed or were stopped", () => {
    expect(rerun([passed, failed, stopped])).toBe("Every job got a runner; nothing to start again.");
  });

  test("runs only after a failed CI run, a limited number of times, with a token that can only start runs", () => {
    const { on, jobs } = workflow("rerun-unstarted.yml");
    expect(on).toEqual({ workflow_run: { workflows: ["CI"], types: ["completed"] } });
    expect(jobs.rerun!.if).toBe("github.event.workflow_run.conclusion == 'failure' && github.event.workflow_run.run_attempt < 4");
    expect(jobs.rerun!.permissions).toEqual({ actions: "write" });
  });
});

test.skipIf(process.platform === "win32")("a weekly failure opens one issue with a run link", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "slicetest-compatibility-"));
  try {
    writeFileSync(path.join(dir, "gh"), `#!/bin/sh
case "$2" in
  list) echo "$EXISTING_ISSUE" ;;
  create) shift 2; printf '%s\\n' "$@" ;;
  *) exit 1 ;;
esac\n`, { mode: 0o755 });
    const notify = runs(workflow("compatibility.yml").jobs.notify!);
    const run = (existingIssue: string) => spawnSync("bash", ["-e", "-c", notify], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}${path.delimiter}${process.env.PATH}`,
        EXISTING_ISSUE: existingIssue,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "revo1290/slicetest",
        GITHUB_RUN_ID: "123",
      },
    });
    const first = run("");
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("Latest dependency compatibility failed");
    expect(first.stdout).toContain("https://github.com/revo1290/slicetest/actions/runs/123");
    const repeat = run("42");
    expect(repeat.status, repeat.stderr).toBe(0);
    expect(repeat.stdout).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("release.yml", () => {
  // Read in each test, so a missing file fails these tests and not the whole file.
  const release = () => workflow("release.yml");
  const jobs = () => Object.entries(release().jobs);

  test("runs on a version tag and by hand", () => {
    expect(release().on).toEqual({ push: { tags: ["v*"] }, workflow_dispatch: null });
  });

  test("tests what it publishes: npm ci, typecheck, npm test and test:dist, then packs only if the tests left the commit's files as they were", () => {
    const [, testJob] = jobs().find(([, job]) => /npm pack/.test(runs(job)))!;
    const script = runs(testJob);
    const order = ["npm ci", "npm run typecheck", "npm test", "npm run test:dist", "git status --porcelain", "npm pack", "npm sbom --sbom-format cyclonedx"].map((c) => script.indexOf(c));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("no setup-node step restores a package-manager cache, which a cache another workflow wrote could poison", () => {
    // setup-node 5+ turns caching on by itself once package.json names a packageManager.
    const setups = jobs().flatMap(([, job]) => job.steps.filter((s) => s.uses?.startsWith("actions/setup-node@")));
    expect(setups.length).toBeGreaterThan(0);
    expect(setups.filter((s) => s.with?.["package-manager-cache"] !== false)).toEqual([]);
  });

  test("only the job that publishes can mint an id-token, and it runs no tests or install scripts", () => {
    const withToken = jobs().filter(([, job]) => typeof job.permissions === "object" && job.permissions["id-token"] === "write");
    expect(withToken.map(([name]) => name)).toEqual(["publish"]);
    const [, publish] = withToken[0]!;
    // Without "./", npm reads "release/slicetest-x.tgz" as the GitHub repository release/slicetest-x.tgz.
    expect(runs(publish)).toMatch(/npm publish "?\.\/\S+\.tgz"? --provenance --access public/);
    expect(runs(publish)).not.toMatch(/npm (ci|install|test|run)\b/);
    expect(publish.needs).toBe("test");
    expect(publish.if).toBe("github.ref_type == 'tag'");
  });

  test("the clean-tree check before packing covers every file npm packs, except the build", () => {
    const script = runs(release().jobs.test!);
    const pathspec = script.match(/git status --porcelain --untracked-files=all --ignored -- (.+)\)/)![1]!.split(" ").map((p) => p.replace(/'/g, ""));
    const packed = (JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8", shell: process.platform === "win32" })) as { files: { path: string }[] }[])[0]!.files;
    const covered = (file: string) => pathspec.some((p) => (p.endsWith("*") ? file.startsWith(p.slice(0, -1)) && !file.includes("/") : file === p || file.startsWith(`${p}/`)));
    expect(packed.map((f) => f.path).filter((f) => !f.startsWith("dist/") && !covered(f))).toEqual([]);
  });
});

// The publish job runs on Ubuntu, and its steps are bash: run them as they are, with npm and gh faked.
describe.skipIf(process.platform === "win32")("release.yml publish steps", () => {
  const step = (name: string) => {
    const found = workflow("release.yml").jobs.publish!.steps.find((s) => s.run && (name === "publish" ? /npm publish/.test(s.run) : (s as { name?: string }).name === name));
    return found!.run!;
  };
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  const project = (version: string, changelog = `# Changelog\n\n## ${version}\n\n- A change.\n`) => {
    const dir = mkdtempSync(path.join(tmpdir(), "slicetest-release-"));
    dirs.push(dir);
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "slicetest", version }));
    writeFileSync(path.join(dir, "CHANGELOG.md"), changelog);
    mkdirSync(path.join(dir, "bin"));
    for (const tool of ["npm", "gh"]) {
      const fake = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "$FAKE_NPM_VERSION"; exit 0; fi\necho "${tool} $*" >> "$CALLS"\n[ "$1 $2" = "release view" ] && [ -z "$FAKE_RELEASE_EXISTS" ] && exit 1\nexit 0\n`;
      writeFileSync(path.join(dir, "bin", tool), fake, { mode: 0o755 });
    }
    return dir;
  };
  const run = (dir: string, script: string, env: Record<string, string>) => {
    const calls = path.join(dir, "calls.log");
    const githubEnv = path.join(dir, "github.env");
    writeFileSync(calls, "");
    writeFileSync(githubEnv, "");
    const result = spawnSync("bash", ["-e", "-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`, CALLS: calls, GITHUB_ENV: githubEnv, GITHUB_REPOSITORY: "revo1290/slicetest", FAKE_NPM_VERSION: "11.6.0", ...env },
    });
    return { status: result.status, out: result.stdout + result.stderr, calls: readFileSync(calls, "utf8"), env: readFileSync(githubEnv, "utf8") };
  };
  // What the check step wrote to $GITHUB_ENV, as the later steps of the job see it.
  const checked = (dir: string, tag: string) => {
    const result = run(dir, step("Check the tag, the version and npm"), { GITHUB_REF_NAME: tag });
    expect(result.status, result.out).toBe(0);
    return { GITHUB_REF_NAME: tag, ...Object.fromEntries(result.env.trim().split("\n").map((l) => l.split("=") as [string, string])) };
  };

  test("a release goes to the latest dist-tag and a GitHub release with the SBOM and the changelog section", () => {
    const dir = project("0.12.0");
    const env = checked(dir, "v0.12.0");
    expect(env).toMatchObject({ VERSION: "0.12.0", DIST_TAG: "latest" });
    const release = run(dir, step("GitHub release with the SBOM"), env);
    expect(release.status, release.out).toBe(0);
    expect(release.calls).toContain("gh release create v0.12.0 release/slicetest-0.12.0.cdx.json --repo revo1290/slicetest --verify-tag --title v0.12.0 --notes-file notes.md\n");
    expect(readFileSync(path.join(dir, "notes.md"), "utf8").trim()).toBe("- A change.");
    const publish = run(dir, step("publish"), env);
    expect(publish.calls).toBe("npm publish ./release/slicetest-0.12.0.tgz --provenance --access public --tag latest\n");
  });

  test("a prerelease goes to the next dist-tag and is marked as a prerelease on GitHub", () => {
    const dir = project("0.12.0-beta.1");
    const env = checked(dir, "v0.12.0-beta.1");
    expect(env).toMatchObject({ VERSION: "0.12.0-beta.1", DIST_TAG: "next" });
    expect(run(dir, step("GitHub release with the SBOM"), env).calls).toMatch(/^gh release create v0\.12\.0-beta\.1 .* --prerelease\n/m);
    expect(run(dir, step("publish"), env).calls).toBe("npm publish ./release/slicetest-0.12.0-beta.1.tgz --provenance --access public --tag next\n");
  });

  test("an existing GitHub release (made by hand, or by a run whose publish failed) gets the SBOM uploaded again", () => {
    const dir = project("0.12.0");
    const release = run(dir, step("GitHub release with the SBOM"), { ...checked(dir, "v0.12.0"), FAKE_RELEASE_EXISTS: "1" });
    expect(release.calls).toContain("gh release upload v0.12.0 release/slicetest-0.12.0.cdx.json --repo revo1290/slicetest --clobber\n");
    expect(release.calls).not.toContain("release create");
  });

  test.each([
    ["a tag that isn't the version", "0.12.0", "v0.12.1", "11.6.0", "The tag v0.12.1 doesn't name the version in package.json (0.12.0)"],
    ["npm too old for trusted publishing", "0.12.0", "v0.12.0", "11.5.0", "npm 11.5.0 is too old for trusted publishing"],
  ])("the check step stops on %s", (_, version, tag, npm, message) => {
    const result = run(project(version), step("Check the tag, the version and npm"), { GITHUB_REF_NAME: tag, FAKE_NPM_VERSION: npm });
    expect(result.status).toBe(1);
    expect(result.out).toContain(message);
  });

  test("a version with no changelog section stops before anything is released", () => {
    const dir = project("0.12.0", "# Changelog\n\n## 0.11.0\n\n- Old.\n");
    const release = run(dir, step("GitHub release with the SBOM"), checked(dir, "v0.12.0"));
    expect(release.status).toBe(1);
    expect(release.out).toContain('CHANGELOG.md has no "## 0.12.0" section');
    expect(release.calls).toBe("");
  });
});

test("CodeQL analyzes JavaScript / TypeScript and the workflows on pushes to main and on pull requests", () => {
  const codeql = workflow("codeql.yml");
  expect(codeql.on).toMatchObject({ push: { branches: ["main"] }, pull_request: null });
  const [job] = Object.values(codeql.jobs) as (Job & { strategy?: { matrix?: { language?: string[] } } })[];
  expect(job!.strategy?.matrix?.language).toEqual(["javascript-typescript", "actions"]);
  expect(job!.steps.find((s) => s.uses?.startsWith("github/codeql-action/init@"))?.with?.languages).toBe("${{ matrix.language }}");
  expect(job!.steps.find((s) => s.uses?.startsWith("github/codeql-action/analyze@"))?.with?.category).toBe("/language:${{ matrix.language }}");
});

test("Scorecard publishes its results", () => {
  const steps = Object.values(workflow("scorecard.yml").jobs).flatMap((j) => j.steps);
  expect(steps.find((s) => s.uses?.startsWith("ossf/scorecard-action@"))?.with?.publish_results).toBe(true);
});

test("Dependabot updates npm and the Actions weekly, minor and patch updates in one PR each", () => {
  const config = parse(read(".github/dependabot.yml")) as {
    updates: { "package-ecosystem": string; directory: string; schedule: { interval: string }; groups: Record<string, { "update-types": string[] }> }[];
  };
  expect(config.updates.map((u) => u["package-ecosystem"]).sort()).toEqual(["github-actions", "npm"]);
  for (const update of config.updates) {
    expect(update.directory).toBe("/");
    expect(update.schedule.interval).toBe("weekly");
    expect(Object.values(update.groups).map((g) => [...g["update-types"]].sort())).toEqual([["minor", "patch"]]);
  }
});

test("README shows the CodeQL and Scorecard badges", () => {
  const readme = read("README.md");
  expect(readme).toContain("https://github.com/revo1290/slicetest/actions/workflows/codeql.yml/badge.svg");
  expect(readme).toContain("https://api.scorecard.dev/projects/github.com/revo1290/slicetest/badge");
});

test("CI exercises older MySQL releases and the SQL Server fixture on Windows", () => {
  const { mysql, "sqlserver-windows": sqlserver } = workflow("ci.yml").jobs;
  expect(mysql!.strategy?.matrix).toMatchObject({ mysql: ["8.0", "8.4"] });
  expect(runs(mysql!)).toContain("npx vitest run --project mysql");
  expect(sqlserver!["runs-on"]).toBe("windows-latest");
  expect(runs(sqlserver!)).toContain("npx vitest run --project mssql");
  expect(runs(sqlserver!)).toContain("test/integration/mssql-driver.test.ts");
});

test("scheduled scale checks measure a real PostgreSQL server on Linux and Windows and retain the results", () => {
  const perf = workflow("performance.yml");
  const job = perf.jobs.scale!;
  expect(perf.on.schedule).toHaveLength(1);
  expect(job.strategy?.matrix?.include).toEqual([
    { os: "ubuntu-latest", server: "container", engine: "postgres-container" },
    { os: "windows-latest", server: "local", engine: "postgres-local" },
  ]);
  expect(job.env?.SLICETEST_SCALE_CHECK).toBe("1");
  expect(runs(job)).toContain("node examples/scale/reset.mjs");
  expect(runs(job)).toContain("node examples/scale/suite.mjs");
  expect(job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"))?.with?.path).toBe(".scale-results/*.json");
});
