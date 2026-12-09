import { expect, test } from "vitest";
import { loadContainers, nodeTooOldForContainers, startAgainAfterCrash } from "../../src/environment/container-runtime.js";

test.each([
  ["20.20.2", true],
  ["22.21.1", true],
  ["22.22.0", false],
  ["24.13.0", false],
  ["26.0.0", false],
])("Node %s is too old for Testcontainers: %s", (version, old) => {
  expect(nodeTooOldForContainers(version)).toBe(old);
});

test("a container library that won't load on an old Node says so, and where to go instead", async () => {
  const broken = () => Promise.reject(new TypeError("webidl.util.markAsUncloneable is not a function"));

  const err = await loadContainers(broken, "20.20.2").catch((e: Error) => e);

  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toContain("Node.js 20.20.2 can't load the container library (webidl.util.markAsUncloneable is not a function)");
  expect((err as Error).message).toContain("needs Node.js 22.22 or later");
  expect((err as Error).message).toContain("SLICETEST_DATABASE_URL");
});

test("on a current Node the original error and the loaded module pass through untouched", async () => {
  const boom = new Error("Cannot find package");
  await expect(loadContainers(() => Promise.reject(boom), "24.13.0")).rejects.toBe(boom);
  await expect(loadContainers(async () => ({ ok: 1 }), "20.20.2")).resolves.toEqual({ ok: 1 });
});

test("a container start is tried again only while the server crashed starting up, up to the attempts given", async () => {
  const crash = Object.assign(new Error("didn't start"), { logs: ["This program has encountered a fatal error and cannot continue running"] });
  const notes: string[] = [];
  let calls = 0;
  const started = await startAgainAfterCrash(async () => (++calls < 3 ? Promise.reject(crash) : "up"), { attempts: 3, crashed: /encountered a fatal error/, note: (n) => notes.push(n) });
  expect(started).toBe("up");
  expect(calls).toBe(3);
  expect(notes).toEqual(["crashed while starting (attempt 1 of 3); starting a new one", "crashed while starting (attempt 2 of 3); starting a new one"]);

  calls = 0;
  await expect(startAgainAfterCrash(async () => (calls++, Promise.reject(crash)), { attempts: 2, crashed: /encountered a fatal error/, note: () => {} })).rejects.toBe(crash);
  expect(calls).toBe(2);

  const refused = Object.assign(new Error("license not accepted"), { logs: ["The SQL Server End-User License Agreement (EULA) must be accepted"] });
  calls = 0;
  await expect(startAgainAfterCrash(async () => (calls++, Promise.reject(refused)), { attempts: 3, crashed: /encountered a fatal error/, note: () => {} })).rejects.toBe(refused);
  expect(calls).toBe(1);
});
