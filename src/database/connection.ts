/**
 * The parts of the database URL, for apps that don't take one URL: JDBC (Spring's
 * `spring.datasource.url` plus username / password), or separate host / port / name settings.
 */
export function connectionVars(engine: string, url: string, sqlitePath?: string): Record<string, string> {
  if (engine === "sqlite") return { "db.jdbcUrl": `jdbc:sqlite:${sqlitePath}`, "db.adoNet": `Data Source=${sqlitePath}` };
  const u = new URL(url);
  if (engine === "mssql") return mssqlVars(u);
  const port = u.port || (engine === "mysql" ? "3306" : "5432");
  const name = decodeURIComponent(u.pathname.replace(/^\//, ""));
  return {
    "db.host": u.hostname,
    "db.port": port,
    "db.name": name,
    "db.user": decodeURIComponent(u.username),
    "db.password": decodeURIComponent(u.password),
    "db.jdbcUrl": `jdbc:${engine === "mysql" ? "mysql" : "postgresql"}://${u.hostname}:${port}/${encodeURIComponent(name)}`,
    // ADO.NET (Npgsql, MySqlConnector), as .NET apps read `ConnectionStrings__Default`.
    "db.adoNet": [
      `${engine === "mysql" ? "Server" : "Host"}=${u.hostname}`,
      `Port=${port}`,
      `Database=${name}`,
      `${engine === "mysql" ? "User ID" : "Username"}=${decodeURIComponent(u.username)}`,
      `Password=${adoValue(decodeURIComponent(u.password))}`,
    ].join(";"),
  };
}

/** `sqlserver://user:password@host:port?database=name`, the form go-mssqldb and Atlas take; no database means master. */
export function mssqlDatabase(u: URL) {
  return u.searchParams.get("database") || "master";
}

function mssqlVars(u: URL): Record<string, string> {
  const port = u.port || "1433";
  const name = mssqlDatabase(u);
  const user = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  return {
    "db.host": u.hostname,
    "db.port": port,
    "db.name": name,
    "db.user": user,
    "db.password": password,
    // The container's certificate is self-signed; mssql-jdbc 10+ and Microsoft.Data.SqlClient 4+ encrypt by default.
    "db.jdbcUrl": `jdbc:sqlserver://${u.hostname}:${port};databaseName=${name};trustServerCertificate=true`,
    "db.adoNet": [`Server=${u.hostname},${port}`, `Database=${name}`, `User Id=${user}`, `Password=${adoValue(password)}`, "TrustServerCertificate=True"].join(";"),
  };
}

/** ADO.NET values with `;` or quotes are quoted. */
function adoValue(v: string) {
  return /[;'"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

// pg takes everything up to the last @ before the query as the password, so a password with a bare @ or / must not end the mask early.
export function maskPassword(url: string) {
  return url.replace(/\/\/([^:/@?#]*):[^?#]*@/, "//$1:***@").replace(/([?&](?:password|pass|pwd|sslpassword)=)[^&#]*/gi, "$1***");
}
