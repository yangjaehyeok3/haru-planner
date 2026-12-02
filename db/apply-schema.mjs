import postgres from "postgres";
import fs from "node:fs";
const sql = postgres(process.env.POSTGRES_URL_NON_POOLING.replace(/[?&]sslmode=[^&]*/, ""), { ssl: { rejectUnauthorized: false }, max: 1 });
await sql.unsafe(fs.readFileSync(process.argv[2], "utf8"));
const t = await sql`select table_name from information_schema.tables where table_schema='public' order by 1`;
console.log("tables:", t.map(r => r.table_name).join(", "));
await sql.end();
