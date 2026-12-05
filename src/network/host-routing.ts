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
