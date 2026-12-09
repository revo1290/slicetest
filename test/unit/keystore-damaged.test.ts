// A damaged trust store is reported as one, not with the error of the byte the reader stopped at.
import { expect, test } from "vitest";
import { KeystoreError, readTrustStore } from "../../src/network/keystore.js";

test.each([
  ["a JKS header and nothing else", "cececece", "damaged JKS trust store"],
  ["a JKS cut off in its entry count", "feedfeed0000000200", "damaged JKS trust store"],
  ["a PKCS#12 SEQUENCE that is cut short", "308245", "damaged PKCS#12 trust store"],
  ["a PKCS#12 with a length longer than four bytes", "30858080808080", "damaged PKCS#12 trust store"],
  ["a PKCS#12 holding an empty SEQUENCE", "3000", "damaged PKCS#12 trust store"],
])("%s", (_, hex, message) => {
  const read = () => readTrustStore(Buffer.from(hex, "hex"));
  expect(read).toThrow(KeystoreError);
  expect(read).toThrow(message);
});
