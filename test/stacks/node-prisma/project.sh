npm init -y >/dev/null
npm pkg set type=module scripts.start="node server.js" >/dev/null
npm i --silent --no-audit --no-fund express@5 prisma@7 @prisma/client@7 @prisma/adapter-pg pg
mkdir -p prisma/migrations/0001_init
cat > prisma/schema.prisma <<'E'
datasource db {
  provider = "postgresql"
}
generator client {
  provider = "prisma-client"
  output   = "../generated"
}
model Item {
  id   Int    @id @default(autoincrement())
  name String
}
E
cat > prisma.config.ts <<'E'
import { defineConfig, env } from "prisma/config";
export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: { url: env("DATABASE_URL") },
});
E
echo 'provider = "postgresql"' > prisma/migrations/migration_lock.toml
DATABASE_URL=postgresql://localhost/unused npx prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script | sed '/^Loaded Prisma config/d' > prisma/migrations/0001_init/migration.sql
DATABASE_URL=postgresql://localhost/unused npx prisma generate >/dev/null
cat > server.js <<'E'
import express from "express";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/client.ts";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const app = express();
app.use(express.json());
app.get("/", (_req, res) => res.json({ ok: true }));
app.post("/items", async (req, res) => res.status(201).json(await prisma.item.create({ data: { name: req.body.name } })));
app.listen(process.env.PORT);
E
