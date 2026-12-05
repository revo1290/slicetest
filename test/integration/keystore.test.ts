import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, test } from "vitest";
import { KeystoreError, readTrustStore } from "../../src/network/keystore.js";
import { Authority, pkcs12TrustStore } from "../../src/network/x509.js";

const exec = promisify(execFile);
const corp = new Authority("Example Corp Root CA");
const other = new Authority("Example Corp Proxy CA");
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-keystore-"));
  await writeFile(path.join(dir, "corp.pem"), corp.pem);
  await writeFile(path.join(dir, "other.pem"), other.pem);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

/** A JKS file as keytool writes it: one trusted certificate entry per certificate, then a SHA-1 digest. */
function jks(certs: Buffer[], version = 2) {
  const parts: Buffer[] = [];
  const u32 = (n: number) => Buffer.from([n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
  const utf = (s: string) => Buffer.concat([Buffer.from([0, s.length]), Buffer.from(s)]);
  parts.push(u32(0xfeedfeed), u32(version), u32(certs.length + 1));
  // A private key entry first, so the reader has to skip it.
  parts.push(u32(1), utf("server"), Buffer.alloc(8), u32(3), Buffer.from([1, 2, 3]), u32(1), ...(version === 2 ? [utf("X.509")] : []), u32(other.der.length), other.der);
  certs.forEach((der, i) => parts.push(u32(2), utf(`ca-${i}`), Buffer.alloc(8), ...(version === 2 ? [utf("X.509")] : []), u32(der.length), der));
  parts.push(Buffer.alloc(20));
  return Buffer.concat(parts);
}

test("a JKS store gives its trusted certificate entries, not the chains of key entries", () => {
  expect(readTrustStore(jks([corp.der]))).toEqual([corp.der]);
  expect(readTrustStore(jks([corp.der], 1))).toEqual([corp.der]);
});

test("a certificate-only PKCS#12 store, as slicetest writes it, reads back", () => {
  expect(readTrustStore(pkcs12TrustStore([{ alias: "corp", der: corp.der }, { alias: "other", der: other.der }]))).toEqual([corp.der, other.der]);
});

test("a file that is no trust store is refused, saying what was expected", () => {
  expect(() => readTrustStore(Buffer.from("-----BEGIN CERTIFICATE-----"))).toThrow(new KeystoreError("not a JKS, JCEKS or PKCS#12 trust store"));
});

const keytool = await exec("keytool", ["-help"]).then(() => true, () => false);

/** A store made by the JDK's own keytool, with `-J` options choosing how PKCS#12 protects certificates. */
async function made(name: string, type: string, password: string, jvm: string[] = []) {
  const file = path.join(dir, name);
  for (const [alias, pem] of [["corp", "corp.pem"], ["other", "other.pem"]]) {
    await exec("keytool", [...jvm.map((o) => `-J${o}`), "-importcert", "-noprompt", "-alias", alias!, "-file", path.join(dir, pem!), "-keystore", file, "-storetype", type, "-storepass", password]);
  }
  return readFile(file);
}

test.runIf(keytool)("keytool's JKS and PKCS#12 stores read back, whichever way the certificates are protected", async () => {
  const both = [corp.der, other.der];
  const sorted = (certs: Buffer[]) => certs.map((c) => c.toString("hex")).sort();
  expect(sorted(readTrustStore(await made("store.jks", "JKS", "changeit")))).toEqual(sorted(both));
  // What this JDK's keytool writes by default: PBES2 with PBKDF2-HMAC-SHA256 and AES-256.
  expect(sorted(readTrustStore(await made("store.p12", "PKCS12", "changeit")))).toEqual(sorted(both));
  expect(sorted(readTrustStore(await made("secret.p12", "PKCS12", "s3cret!"), ["s3cret!"]))).toEqual(sorted(both));
  expect(sorted(readTrustStore(await made("open.p12", "PKCS12", "changeit", ["-Dkeystore.pkcs12.certProtectionAlgorithm=NONE", "-Dkeystore.pkcs12.macAlgorithm=NONE"])))).toEqual(sorted(both));
  expect(sorted(readTrustStore(await made("3des.p12", "PKCS12", "changeit", ["-Dkeystore.pkcs12.certProtectionAlgorithm=PBEWithSHA1AndDESede"])))).toEqual(sorted(both));
}, 120_000);

test.runIf(keytool)("a store the passwords tried don't open, or encrypted with RC2, says what to do", async () => {
  const locked = await made("locked.p12", "PKCS12", "not-the-default");
  expect(() => readTrustStore(locked)).toThrow(/none of the passwords tried opens them \(set -Djavax\.net\.ssl\.trustStorePassword\)/);
  const legacy = await made("legacy.p12", "PKCS12", "changeit", ["-Dkeystore.pkcs12.legacy"]);
  expect(() => readTrustStore(legacy)).toThrow(/encrypted with RC2/);
}, 120_000);
