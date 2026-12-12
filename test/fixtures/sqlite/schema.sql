CREATE TABLE authors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
CREATE TABLE posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id INTEGER NOT NULL REFERENCES authors(id),
  title TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 0
);
-- updated_at has no default, as Prisma's @updatedAt: db.make fills it, the database fills created_at.
CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
