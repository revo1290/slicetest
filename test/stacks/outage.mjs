// A package registry that refuses or drops a download says nothing about slicetest: run.mjs tries that stack again.
// Only what a registry or the network causes: a 404 or a version that doesn't resolve is a real failure.
const OUTAGE = [
  /\b(?:429|50[234])\b.*(?:Too Many Requests|Bad Gateway|Service Unavailable|Gateway Time-?out)/i,
  /npm (?:error|ERR!) code (?:E429|E50[234]|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/,
];

/** The line that shows the outage, or undefined. */
export function registryOutage(output) {
  return output.split("\n").find((line) => OUTAGE.some((p) => p.test(line)))?.trim();
}
