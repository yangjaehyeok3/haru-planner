// 한 번만 실행: 예전 Redis(Upstash)에 있던 계정·일정·알림 기기를 Supabase 테이블로 옮김
import { redis, sql } from "../api/_lib.js";
import { saveState } from "../api/data.js";

let cursor = "0", keys = [];
do { const [c, ks] = await redis("SCAN", cursor, "MATCH", "user:*", "COUNT", 200); cursor = c; keys.push(...ks); } while (cursor !== "0");
console.log("accounts in redis:", keys.length);
for (const k of keys) {
  const username = k.slice(5);
  const u = JSON.parse(await redis("GET", k));
  const [row] = await sql()`insert into users (username, password_hash, password_salt, created_at)
    values (${username}, ${u.hash}, ${u.salt}, ${new Date(u.created || Date.now())})
    on conflict (username) do update set password_hash = excluded.password_hash returning id`;
  await sql()`insert into profiles (user_id, event_remind_min, task_remind_min) values (${row.id}, 10, 0) on conflict (user_id) do nothing`;
  const raw = await redis("GET", `data:${username}`);
  let n = { e: 0, t: 0 };
  if (raw) { const st = JSON.parse(raw); await saveState(row.id, st); n = { e: (st.events || []).length, t: (st.tasks || []).length }; }
  const subs = (await redis("HVALS", `subs:${username}`)) || [];
  for (const sraw of subs) { const s = JSON.parse(sraw);
    await sql()`insert into push_devices (endpoint, user_id, p256dh, auth) values (${s.endpoint}, ${row.id}, ${s.keys.p256dh}, ${s.keys.auth}) on conflict (endpoint) do update set user_id = excluded.user_id`; }
  console.log(`- ${username.slice(0, 2)}***: events ${n.e}, tasks ${n.t}, devices ${subs.length}`);
}
const [c] = await sql()`select (select count(*) from users) u, (select count(*) from events) e, (select count(*) from tasks) t`;
console.log("supabase now:", c);
await sql().end();
