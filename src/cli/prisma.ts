/** The environment variables a Prisma schema's datasource reads, and by which field. */
export function prismaDatasourceEnv(schema: string): { field: "url" | "directUrl" | "shadowDatabaseUrl"; name: string }[] {
  const source = /\bdatasource\s+\w+\s*\{([^}]*)\}/.exec(schema)?.[1] ?? "";
  return [...source.matchAll(/^\s*(url|directUrl|shadowDatabaseUrl)\s*=\s*env\(\s*"([^"]+)"\s*\)/gm)].map((m) => ({ field: m[1] as "url" | "directUrl" | "shadowDatabaseUrl", name: m[2]! }));
}
