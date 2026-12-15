import { isIP } from "node:net";

/**
 * The entry of `map` for `host`: an exact name, else the closest `*.domain` pattern
 * (which covers every subdomain, at any depth, but not the domain itself).
 */
export function lookupHost<T>(map: ReadonlyMap<string, T>, host: string): T | undefined {
  host = host.toLowerCase();
  const exact = map.get(host);
  if (exact !== undefined) return exact;
  for (let i = host.indexOf("."); i >= 0; i = host.indexOf(".", i + 1)) {
    const wildcard = map.get(`*${host.slice(i)}`);
    if (wildcard !== undefined) return wildcard;
  }
  return undefined;
}

// `a.co.jp` and `b.co.jp` share nothing a stub should cover.
const PUBLIC_SUFFIX = /^(co|com|net|org|ac|ne|or|go|gov|edu)\.[a-z]{2}$/;

/** `hosts` for a message: four or more subdomains of one domain become the `*.domain` pattern a stub takes. */
export function summarizeHosts(hosts: Iterable<string>): string[] {
  const all = [...hosts];
  // An address has no domain, and a line that carries a reason ("host (not reached: …)") keeps it.
  const parent = (host: string) => (isIP(host) || host.includes(" ") ? "" : host.slice(host.indexOf(".") + 1));
  const under = new Map<string, string[]>();
  for (const host of all) {
    const domain = parent(host);
    if (domain === host || !domain.includes(".") || PUBLIC_SUFFIX.test(domain)) continue;
    under.set(domain, [...(under.get(domain) ?? []), host]);
  }
  const out = all.map((host) => {
    const group = under.get(parent(host));
    return group && group.length >= 4 ? `*.${parent(host)} (${group.length} hosts: ${group.slice(0, 3).join(", ")}, …)` : host;
  });
  return [...new Set(out)];
}
