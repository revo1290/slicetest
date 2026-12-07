import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { KeystoreError, readTrustStore } from "../../src/network/keystore.js";
import { Authority } from "../../src/network/x509.js";

const tlv = (tag: number, ...items: Buffer[]) => {
  const body = Buffer.concat(items);
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
};
const seq = (...i: Buffer[]) => tlv(0x30, ...i);
const octets = (b: Buffer) => tlv(0x04, b);
const int = (n: number) => tlv(0x02, Buffer.from([n]));
const explicit = (n: number, ...i: Buffer[]) => tlv(0xa0 + n, ...i);
const oid = (dotted: string) => {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const bytes = [a! * 40 + b!];
  for (const v of rest) {
    const chunk = [v! & 0x7f];
    for (let x = Math.floor(v! / 128); x > 0; x = Math.floor(x / 128)) chunk.unshift((x & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
};

const AES256 = "2.16.840.1.101.3.4.1.42";
const key = (password: string, salt: Buffer) => pbkdf2Sync(Buffer.from(password), salt, 1, 32, "sha1");

/** A PKCS#12 holding `der` as a trusted certificate, its bag encrypted with PBES2 (PBKDF2-HMAC-SHA1, AES-256) under `password`. */
function pkcs12(der: Buffer, password: string, salt: Buffer, iv: Buffer) {
  const bag = seq(oid("1.2.840.113549.1.12.10.1.3"), explicit(0, seq(oid("1.2.840.113549.1.9.22.1"), explicit(0, octets(der)))));
  const cipher = createCipheriv("aes-256-cbc", key(password, salt), iv);
  const encrypted = Buffer.concat([cipher.update(seq(bag)), cipher.final()]);
  const algorithm = seq(oid("1.2.840.113549.1.5.13"), seq(seq(oid("1.2.840.113549.1.5.12"), seq(octets(salt), int(1))), seq(oid(AES256), octets(iv))));
  const encryptedData = seq(int(0), seq(oid("1.2.840.113549.1.7.1"), algorithm, tlv(0x80, encrypted)));
  const authSafe = seq(seq(oid("1.2.840.113549.1.7.6"), explicit(0, encryptedData)));
  return seq(int(3), seq(oid("1.2.840.113549.1.7.1"), explicit(0, octets(authSafe))));
}

/** Whether `password`'s key happens to leave valid CBC padding on `encrypted`, as one in 256 wrong keys do. */
function paddingHolds(password: string, salt: Buffer, iv: Buffer, encrypted: Buffer) {
  try {
    const d = createDecipheriv("aes-256-cbc", key(password, salt), iv);
    d.update(encrypted);
    d.final();
    return true;
  } catch {
    return false;
  }
}

// A wrong password decrypts to garbage, and about one garbage in 256 still ends in valid padding. Taking that as the
// plaintext stopped the loop before the right password was tried, and the garbage failed later as "length too long".
test("a wrong password whose decryption happens to end in valid padding doesn't stop the right one from being tried", () => {
  const der = new Authority("Example Corp Root CA").der;
  let unlucky = 0;
  for (let tries = 0; unlucky < 20 && tries < 100_000; tries++) {
    const salt = randomBytes(8);
    const iv = randomBytes(16);
    const store = pkcs12(der, "right", salt, iv);
    const cipher = createCipheriv("aes-256-cbc", key("right", salt), iv);
    const encrypted = Buffer.concat([cipher.update(seq(seq(oid("1.2.840.113549.1.12.10.1.3"), explicit(0, seq(oid("1.2.840.113549.1.9.22.1"), explicit(0, octets(der))))))), cipher.final()]);
    if (!paddingHolds("wrong", salt, iv, encrypted)) continue;
    unlucky++;
    expect(readTrustStore(store, ["wrong", "right"])).toEqual([der]);
    // With only the wrong one, it is the documented error and not a parser's.
    expect(() => readTrustStore(store, ["wrong"])).toThrow(KeystoreError);
  }
  expect(unlucky, "found no ciphertext the wrong password leaves valid padding on").toBe(20);
});
