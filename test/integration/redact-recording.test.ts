import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { importHar } from "../../src/stubs/har.js";
import { mergeRecordings, Recorder } from "../../src/stubs/recording.js";
import { Redactor } from "../../src/reporting/redact.js";
import { Stub } from "../../src/stubs/stub.js";

async function upstream() {
  const server = http.createServer((_, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "S3CRET-live", expires_in: 3600, card: "S3CRET-card" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("a recording keeps no secret from the reply or the request, gives the app the real reply while recording, and replays", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-redact-rec-"));
  const { server, url } = await upstream();
  const redactor = Redactor.from({ keys: ["card", "pin"] });
  const file = path.join(dir, "svc.yaml");
  const call = (stub: Stub) => fetch(`${stub.url}/token?api_key=S3CRET-q`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin: "S3CRET-pin", user: "a" }) });
  try {
    const recorder = await Recorder.load("svc", file, url, true, undefined, redactor);
    const stub = await Stub.start("svc");
    stub.fallback((c) => recorder.answer(c), recorder.hint());
    try {
      // The app under test needs the live token to carry on.
      expect(await (await call(stub)).json()).toMatchObject({ access_token: "S3CRET-live" });
      expect(JSON.stringify(recorder.added())).not.toContain("S3CRET");
      await mergeRecordings(file, url, recorder.added());
    } finally {
      await stub.close();
    }
    const text = await readFile(file, "utf8");
    expect(text).not.toContain("S3CRET");
    // Numbers stay numbers, so the app that reads the replay parses it as before.
    expect(text).toContain("expires_in: 3600");

    const replay = await Recorder.load("svc", file, url, false, undefined, redactor);
    const again = await Stub.start("svc");
    again.fallback((c) => replay.answer(c), replay.hint());
    try {
      expect(await (await call(again)).json()).toEqual({ access_token: "[redacted]", expires_in: 3600, card: "[redacted]" });
    } finally {
      await again.close();
    }
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a HAR import keeps no secret either", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-redact-har-"));
  try {
    const har = path.join(dir, "s.har");
    await writeFile(
      har,
      JSON.stringify({
        log: {
          entries: [
            {
              request: { method: "POST", url: "https://api.example.com/login", postData: { mimeType: "application/x-www-form-urlencoded", text: "user=a&password=S3CRET-form" } },
              response: { status: 200, headers: [{ name: "Location", value: "https://x.test/cb?access_token=S3CRET-loc" }], content: { mimeType: "application/json", text: '{"refresh_token":"S3CRET-r"}' } },
            },
          ],
        },
      }),
    );
    const file = path.join(dir, "api.yaml");
    await importHar(har, [{ name: "api", upstream: "https://api.example.com", file }], Redactor.from(undefined));
    expect(await readFile(file, "utf8")).not.toContain("S3CRET");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
