// README's "Verifying a release" relies on these: an Action back on a tag, or id-token on a job that runs
// dependencies' code, would break it without failing CI.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";

const root = path.join(import.meta.dirname, "..");
const workflowsDir = path.join(root, ".github/workflows");
const workflowFiles = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
type Job = { needs?: string | string[]; if?: string; permissions?: Record<string, string> | string; steps: Step[] };
type Workflow = { on: Record<string, unknown>; permissions?: Record<string, string> | string; jobs: Record<string, Job> };
const workflow = (file: string) => parse(read(`.github/workflows/${file}`)) as Workflow;

test("the expected workflows exist", () => {
  expect(workflowFiles.sort()).toEqual(["ci.yml", "codeql.yml", "release.yml", "scorecard.yml"]);
});

describe.each(workflowFiles)("%s", (file) => {
  const text = read(`.github/workflows/${file}`);

  test("pins every external Action to a commit SHA, with the version in a comment", () => {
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

describe("release.yml", () => {
  // Read in each test, so a missing file fails these tests and not the whole file.
  const release = () => workflow("release.yml");
  const jobs = () => Object.entries(release().jobs);
  const runs = (job: Job) => job.steps.map((s) => s.run ?? "").join("\n");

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

  test("checks the tag against package.json and attaches the SBOM to the GitHub release", () => {
    const script = runs(release().jobs.publish!);
    expect(script).toContain('"v$VERSION" != "$GITHUB_REF_NAME"');
    expect(script).toMatch(/gh release (create|upload)[^\n]*slicetest-\$VERSION\.cdx\.json/);
  });
});

test("CodeQL analyzes JavaScript / TypeScript on pushes to main and on pull requests", () => {
  const codeql = workflow("codeql.yml");
  expect(codeql.on).toMatchObject({ push: { branches: ["main"] }, pull_request: null });
  const steps = Object.values(codeql.jobs).flatMap((j) => j.steps);
  expect(steps.find((s) => s.uses?.startsWith("github/codeql-action/init@"))?.with?.languages).toBe("javascript-typescript");
  expect(steps.some((s) => s.uses?.startsWith("github/codeql-action/analyze@"))).toBe(true);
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
