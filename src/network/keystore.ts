/**
 * Reading the certificates out of a Java trust store (JKS, JCEKS or PKCS#12), so the
 * CAs a JVM app trusted before slicetest replaced its trust store are still trusted.
 * Only certificates are read; keys are skipped and integrity MACs aren't checked.
 */
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";

interface Tlv {
  tag: number;
  content: Buffer;
}

/** The TLV at the start of `buf` (DER, plus BER's indefinite lengths), and where the next one starts. */
function readTlv(buf: Buffer, at = 0): Tlv & { end: number } {
  if (at + 2 > buf.length) throw new Error("truncated");
  const tag = buf[at]!;
  let len = buf[at + 1]!;
  let start = at + 2;
  if (len === 0x80) {
    if (!(tag & 0x20)) throw new Error("indefinite length on a primitive value");
    let p = start;
    const parts: Buffer[] = [];
    while (!(buf[p] === 0 && buf[p + 1] === 0)) {
      const child = readTlv(buf, p);
      parts.push(buf.subarray(p, child.end));
      p = child.end;
    }
    return { tag, content: Buffer.concat(parts), end: p + 2 };
  }
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 4) throw new Error("length too long");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[start + i]!;
    start += n;
  }
  if (start + len > buf.length) throw new Error("truncated");
  return { tag, content: buf.subarray(start, start + len), end: start + len };
}

function children(content: Buffer): Tlv[] {
  const out: Tlv[] = [];
  for (let at = 0; at < content.length; ) {
    const t = readTlv(content, at);
    out.push({ tag: t.tag, content: t.content });
    at = t.end;
  }
  return out;
}

function oid(content: Buffer) {
  const parts = [Math.floor(content[0]! / 40), content[0]! % 40];
  let v = 0;
  for (const b of content.subarray(1)) {
    v = v * 128 + (b & 0x7f);
    if (!(b & 0x80)) {
      parts.push(v);
      v = 0;
    }
  }
  return parts.join(".");
}

const integer = (content: Buffer) => content.reduce((n, b) => n * 256 + b, 0);

/** An OCTET STRING, primitive or (BER) constructed from pieces. */
function octets(t: Tlv): Buffer {
  if (t.tag === 0x04 || t.tag === 0x80) return t.content;
  if (t.tag === 0x24 || t.tag === 0xa0) return Buffer.concat(children(t.content).map(octets));
  throw new Error(`expected an OCTET STRING, got tag 0x${t.tag.toString(16)}`);
}

const OID = {
  data: "1.2.840.113549.1.7.1",
  encryptedData: "1.2.840.113549.1.7.6",
  certBag: "1.2.840.113549.1.12.10.1.3",
  safeContentsBag: "1.2.840.113549.1.12.10.1.6",
  x509Certificate: "1.2.840.113549.1.9.22.1",
  localKeyId: "1.2.840.113549.1.9.21",
  pbes2: "1.2.840.113549.1.5.13",
  pbkdf2: "1.2.840.113549.1.5.12",
  sha1And3DES: "1.2.840.113549.1.12.1.3",
  sha1And128RC2: "1.2.840.113549.1.12.1.5",
  sha1And40RC2: "1.2.840.113549.1.12.1.6",
};
const PRF: Record<string, string> = { "1.2.840.113549.2.7": "sha1", "1.2.840.113549.2.8": "sha224", "1.2.840.113549.2.9": "sha256", "1.2.840.113549.2.10": "sha384", "1.2.840.113549.2.11": "sha512" };
const CIPHER: Record<string, { name: string; key: number }> = {
  "2.16.840.1.101.3.4.1.2": { name: "aes-128-cbc", key: 16 },
  "2.16.840.1.101.3.4.1.22": { name: "aes-192-cbc", key: 24 },
  "2.16.840.1.101.3.4.1.42": { name: "aes-256-cbc", key: 32 },
  "1.2.840.113549.3.7": { name: "des-ede3-cbc", key: 24 },
};

/** Thrown when the store is fine but can't be read without something slicetest doesn't have (a password, RC2). */
export class KeystoreError extends Error {}

/** DER certificates of the trusted-certificate entries of a JKS / JCEKS / PKCS#12 store, told apart by content. */
export function readTrustStore(buf: Buffer, passwords: string[] = ["changeit", ""]): Buffer[] {
  const magic = buf.length >= 4 ? buf.readUInt32BE(0) : 0;
  if (magic === 0xfeedfeed || magic === 0xcececece) return damaged("JKS", () => readJks(buf));
  if (buf[0] === 0x30) return damaged("PKCS#12", () => readPkcs12(buf, passwords));
  throw new KeystoreError("not a JKS, JCEKS or PKCS#12 trust store");
}

function damaged(kind: string, read: () => Buffer[]) {
  try {
    return read();
  } catch (e) {
    if (e instanceof KeystoreError) throw e;
    throw new KeystoreError(`damaged ${kind} trust store (${(e as Error).message})`);
  }
}

function readJks(buf: Buffer): Buffer[] {
  let at = 4;
  const u16 = () => ((at += 2), buf.readUInt16BE(at - 2));
  const u32 = () => ((at += 4), buf.readUInt32BE(at - 4));
  const bytes = (n: number) => {
    if (at + n > buf.length) throw new KeystoreError("truncated JKS file");
    return buf.subarray((at += n) - n, at);
  };
  const version = u32();
  if (version !== 1 && version !== 2) throw new KeystoreError(`unknown JKS version ${version}`);
  const cert = () => {
    if (version === 2) bytes(u16()); // certificate type, "X.509"
    return Buffer.from(bytes(u32()));
  };
  const out: Buffer[] = [];
  for (let n = u32(); n > 0; n--) {
    const tag = u32();
    bytes(u16()); // alias
    bytes(8); // date
    if (tag === 1) {
      bytes(u32()); // the protected private key
      for (let chain = u32(); chain > 0; chain--) cert();
    } else if (tag === 2) out.push(cert());
    // A JCEKS secret key is a serialized Java object: nothing after it can be found without Java.
    else if (tag === 3) break;
    else throw new KeystoreError(`unknown JKS entry type ${tag}`);
  }
  return out;
}

function readPkcs12(buf: Buffer, passwords: string[]): Buffer[] {
  const pfx = children(readTlv(buf).content);
  const authSafe = children(pfx[1]!.content);
  if (oid(authSafe[0]!.content) !== OID.data) throw new KeystoreError("PKCS#12 signed with a public key isn't supported");
  const out: Buffer[] = [];
  for (const info of children(readTlv(octets(children(authSafe[1]!.content)[0]!)).content)) {
    const [type, body] = children(info.content);
    const kind = oid(type!.content);
    if (kind === OID.data) out.push(...safeContents(octets(children(body!.content)[0]!)));
    else if (kind === OID.encryptedData) out.push(...safeContents(decrypt(children(children(body!.content)[0]!.content)[1]!, passwords)));
  }
  return out;
}

function safeContents(der: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (const bag of children(readTlv(der).content)) {
    const [id, value, attrs] = children(bag.content);
    const kind = oid(id!.content);
    if (kind === OID.safeContentsBag) out.push(...safeContents(Buffer.concat(children(value!.content).map((c) => encode(c)))));
    if (kind !== OID.certBag) continue;
    // A certificate with a localKeyId is the chain of a key entry, not a trusted certificate.
    if (attrs && children(attrs.content).some((a) => oid(children(a.content)[0]!.content) === OID.localKeyId)) continue;
    const [certType, certValue] = children(children(value!.content)[0]!.content);
    if (oid(certType!.content) === OID.x509Certificate) out.push(Buffer.from(octets(children(certValue!.content)[0]!)));
  }
  return out;
}

function encode(t: Tlv) {
  const n = t.content.length;
  const len = n < 0x80 ? Buffer.from([n]) : (() => {
    const b: number[] = [];
    for (let v = n; v > 0; v = Math.floor(v / 256)) b.unshift(v & 0xff);
    return Buffer.from([0x80 | b.length, ...b]);
  })();
  return Buffer.concat([Buffer.from([t.tag]), len, t.content]);
}

/** An EncryptedContentInfo's plaintext, trying each password; DER that doesn't parse means a wrong one. */
function decrypt(info: Tlv, passwords: string[]): Buffer {
  const [, algorithm, content] = children(info.content);
  const [algId, params] = children(algorithm!.content);
  const alg = oid(algId!.content);
  const data = octets(content!);
  if (alg === OID.sha1And40RC2 || alg === OID.sha1And128RC2) {
    throw new KeystoreError("its certificates are encrypted with RC2 (older JDKs' keytool, or -J-Dkeystore.pkcs12.legacy), which this Node.js can't decrypt");
  }
  const attempt = (password: string): Buffer => {
    if (alg === OID.sha1And3DES) {
      const [salt, iter] = children(params!.content);
      const pw = bmpPassword(password);
      const key = pkcs12Kdf(pw, salt!.content, integer(iter!.content), 1, 24);
      const iv = pkcs12Kdf(pw, salt!.content, integer(iter!.content), 2, 8);
      return run("des-ede3-cbc", key, iv, data);
    }
    if (alg === OID.pbes2) {
      const [kdf, scheme] = children(params!.content);
      const [kdfId, kdfParams] = children(kdf!.content);
      if (oid(kdfId!.content) !== OID.pbkdf2) throw new KeystoreError(`unsupported key derivation ${oid(kdfId!.content)}`);
      const [salt, iter, ...rest] = children(kdfParams!.content);
      const prfAlg = rest.find((r) => r.tag === 0x30);
      const digest = prfAlg ? PRF[oid(children(prfAlg.content)[0]!.content)] : "sha1";
      const [cipherId, iv] = children(scheme!.content);
      const cipher = CIPHER[oid(cipherId!.content)];
      if (!digest || !cipher) throw new KeystoreError(`unsupported PBES2 algorithm ${prfAlg ? oid(children(prfAlg.content)[0]!.content) : ""} ${oid(cipherId!.content)}`.trim());
      const key = pbkdf2Sync(Buffer.from(password, "utf8"), salt!.content, integer(iter!.content), cipher.key, digest);
      return run(cipher.name, key, iv!.content, data);
    }
    throw new KeystoreError(`unsupported encryption ${alg}`);
  };
  for (const password of passwords) {
    try {
      const plain = attempt(password);
      // Not just "the first TLV parses": one wrong key in 256 leaves valid padding, and its garbage began like DER often enough.
      const top = readTlv(plain);
      if (top.tag !== 0x30 || top.end !== plain.length) continue;
      children(top.content);
      return plain;
    } catch (e) {
      if (e instanceof KeystoreError) throw e;
    }
  }
  throw new KeystoreError("its certificates are encrypted and none of the passwords tried opens them (set -Djavax.net.ssl.trustStorePassword)");
}

function run(cipher: string, key: Buffer, iv: Buffer, data: Buffer) {
  const d = createDecipheriv(cipher, key, iv);
  return Buffer.concat([d.update(data), d.final()]);
}

const bmpPassword = (password: string) => Buffer.concat([Buffer.from(password, "utf16le").swap16(), Buffer.alloc(2)]);

/** RFC 7292 appendix B.2, with SHA-1 (the only hash the 3DES scheme uses). */
function pkcs12Kdf(password: Buffer, salt: Buffer, iterations: number, id: number, size: number) {
  const u = 20;
  const v = 64;
  const fill = (b: Buffer) => {
    const out = Buffer.alloc(b.length ? v * Math.ceil(b.length / v) : 0);
    for (let i = 0; i < out.length; i++) out[i] = b[i % b.length]!;
    return out;
  };
  const I = Buffer.concat([fill(salt), fill(password)]);
  const D = Buffer.alloc(v, id);
  const out: Buffer[] = [];
  for (let produced = 0; produced < size; produced += u) {
    let A = createHash("sha1").update(D).update(I).digest();
    for (let i = 1; i < iterations; i++) A = createHash("sha1").update(A).digest();
    out.push(A);
    const B = fill(A).subarray(0, v);
    for (let j = 0; j < I.length; j += v) {
      let carry = 1;
      for (let k = v - 1; k >= 0; k--) {
        const sum = I[j + k]! + B[k]! + carry;
        I[j + k] = sum & 0xff;
        carry = sum >> 8;
      }
    }
  }
  return Buffer.concat(out).subarray(0, size);
}
