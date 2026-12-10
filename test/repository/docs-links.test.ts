// The reference is spread over README.md and docs/, and init and record write links to it into user files:
// a moved section must leave no link behind that lands on the top of a page or on nothing.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { repoRoot } from "../support/paths.js";

const tracked = (pattern: string) =>
  execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", pattern], { cwd: repoRoot, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && existsSync(path.join(repoRoot, f)));
const markdown = tracked("*.md");
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");
const withoutCode = (text: string) => text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\S\n]*$/gm, "");

// GitHub's heading ids: lower case, punctuation dropped except - and _, each space a hyphen, repeats numbered.
const anchorsOf = (file: string) => {
  const seen = new Map<string, number>();
  const ids = new Set<string>();
  for (const line of withoutCode(read(file)).split("\n")) {
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const text = heading[1]!.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]+>/g, "").replace(/`/g, "");
    const base = text.toLowerCase().replace(/[^\p{L}\p{N}\p{M} _-]/gu, "").replace(/ /g, "-");
    const n = seen.get(base);
    seen.set(base, (n ?? -1) + 1);
    ids.add(n === undefined ? base : `${base}-${n + 1}`);
  }
  return ids;
};

const broken = (target: string, anchor: string | undefined) => {
  if (!existsSync(path.join(repoRoot, target))) return "no such file";
  if (!anchor || !target.endsWith(".md") || statSync(path.join(repoRoot, target)).isDirectory()) return undefined;
  return anchorsOf(target).has(decodeURIComponent(anchor)) ? undefined : "no such heading";
};

describe.each(markdown)("%s", (file) => {
  test("every relative link reaches a file and heading in the repository", () => {
    const text = withoutCode(read(file)).replace(/`[^`\n]*`/g, "");
    const problems: string[] = [];
    for (const [, url] of text.matchAll(/\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(url!)) continue;
      const [target, anchor] = url!.split("#");
      const resolved = target ? path.posix.normalize(path.posix.join(path.posix.dirname(file), target)) : file;
      const problem = broken(resolved, anchor);
      if (problem) problems.push(`${url} (${problem})`);
    }
    expect(problems).toEqual([]);
  });
});

test("links the package writes into user files reach a heading in the repository", () => {
  const problems: string[] = [];
  let count = 0;
  for (const file of tracked("src/**/*.ts")) {
    for (const [url, , target, anchor] of read(file).matchAll(/https:\/\/github\.com\/revo1290\/slicetest(\/(?:blob|tree)\/main\/([^\s#"'`)]+))?(?:#([\w%-]+))?/g)) {
      if (!target && !anchor) continue;
      count++;
      const problem = broken(target ?? "README.md", anchor);
      if (problem) problems.push(`${file}: ${url} (${problem})`);
    }
  }
  expect(count).toBeGreaterThan(0);
  expect(problems).toEqual([]);
});
