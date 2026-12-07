// 함께 쓰기: 초대 코드로 같은 달력을 쓰고, ‘함께’ 또는 ‘특정 사람’ 일정을 나눠 봄
// 개인 일정(events)은 그대로 나만 보고, 함께 쓰는 일정만 shared_events에 따로 저장합니다.
import crypto from "node:crypto";
import { sql, userId, readToken, body, allow } from "./_lib.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/, TIME = /^\d{2}:\d{2}$/;
const COLORS = ["pink", "orange", "yellow", "green", "teal", "blue", "purple", "gray"];
const MAX_MEMBERS = 8;
const str = (v, n) => String(v ?? "").slice(0, n);
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 헷갈리는 0/O, 1/I 뺌
const newCode = () => Array.from(crypto.randomBytes(6), b => ALPHA[b % ALPHA.length]).join("");

async function myGroup(id) {
  const [g] = await sql()`select g.id, g.invite_code from share_members m join share_groups g on g.id = m.group_id where m.user_id = ${id}`;
  return g || null;
}
const membersOf = gid => sql()`select u.id, u.username from share_members m join users u on u.id = m.user_id where m.group_id = ${gid} order by m.joined_at`;

async function view(id) {
  const g = await myGroup(id);
  if (!g) return { group: null, events: [] };
  const [mem, events] = await Promise.all([
    membersOf(g.id),
    sql()`select e.id, to_char(e.date,'YYYY-MM-DD') date, to_char(e.start_time,'HH24:MI') s, to_char(e.end_time,'HH24:MI') e, e.title, e.memo, e.priority, e.color, e.icon,
            ua.username who, uc.username by
          from shared_events e left join users ua on ua.id = e.assignee left join users uc on uc.id = e.created_by
          where e.group_id = ${g.id} and e.date >= current_date - 90 order by e.date, e.start_time limit 3000`,
  ]);
  return {
    group: { code: g.invite_code, members: mem.map(m => ({ u: m.username, me: m.id === id })) },
    events: events.map(e => ({ id: e.id, date: e.date, start: e.s, end: e.e, title: e.title, memo: e.memo, priority: e.priority,
      color: e.color || undefined, icon: e.icon || undefined, who: e.who || "together", by: e.by || "" })),
  };
}

// 앱이 보낸 일정 하나를 검사해서 DB 행으로
function toRow(e, gid, me, memberIds) {
  if (!e || typeof e.id !== "string" || !/^[\w-]{1,40}$/.test(e.id)) return null;
  if (!DATE.test(e.date) || !TIME.test(e.start) || !TIME.test(e.end) || !(e.end > e.start)) return null;
  const assignee = e.who === "together" ? null : memberIds.get(e.who);
  if (assignee === undefined) return null; // 이 달력 사람이 아님
  return { id: e.id, group_id: gid, created_by: me, assignee, date: e.date, start_time: e.start, end_time: e.end,
    title: str(e.title, 80) || "일정", memo: str(e.memo, 500), priority: [1, 2, 3].includes(+e.priority) ? +e.priority : 2,
    color: COLORS.includes(e.color) ? e.color : null, icon: typeof e.icon === "string" && /^[a-z0-9-]{1,24}$/.test(e.icon) ? e.icon : null };
}

export default async function handler(req, res) {
  const u = readToken(req);
  if (!u) { res.status(401).json({ error: "login_required" }); return; }
  try {
    const id = await userId(u);
    if (!id) { res.status(401).json({ error: "login_required" }); return; }
    const db = sql();
    if (req.method === "GET") {
      const code = str(req.query?.code, 12).toUpperCase();
      if (code) { // 초대 코드 미리 보기: 누구의 달력인지
        if (!(await allow(`rl:sharecode:${u}`, 30, 3600))) { res.status(429).json({ error: "too_many" }); return; }
        const [g] = await db`select id from share_groups where invite_code = ${code}`;
        if (!g) { res.status(404).json({ error: "not_found" }); return; }
        const mem = await membersOf(g.id);
        res.status(200).json({ members: mem.map(m => m.username), full: mem.length >= MAX_MEMBERS, mine: mem.some(m => m.id === id) });
        return;
      }
      res.status(200).json(await view(id));
      return;
    }
    if (req.method !== "POST") { res.status(405).json({ error: "method" }); return; }
    const b = body(req);
    const g = await myGroup(id);

    if (b.action === "create") {
      if (!g) {
        for (let i = 0; i < 5; i++) {
          try {
            await db.begin(async tx => {
              const [ng] = await tx`insert into share_groups (invite_code, created_by) values (${newCode()}, ${id}) returning id`;
              await tx`insert into share_members (group_id, user_id) values (${ng.id}, ${id})`;
            });
            break;
          } catch (e) { if (e.code !== "23505") throw e; } // 코드가 겹치면 다시
        }
      }
      res.status(200).json(await view(id));
      return;
    }
    if (b.action === "join") {
      if (!(await allow(`rl:sharejoin:${u}`, 20, 3600))) { res.status(429).json({ error: "too_many" }); return; }
      const code = str(b.code, 12).toUpperCase().replace(/[^A-Z0-9]/g, "");
      const [t] = await db`select id from share_groups where invite_code = ${code}`;
      if (!t) { res.status(404).json({ error: "not_found" }); return; }
      if (g && g.id === t.id) { res.status(200).json(await view(id)); return; }
      if (g) { res.status(409).json({ error: "already" }); return; }
      const [{ n }] = await db`select count(*)::int n from share_members where group_id = ${t.id}`;
      if (n >= MAX_MEMBERS) { res.status(409).json({ error: "full" }); return; }
      await db`insert into share_members (group_id, user_id) values (${t.id}, ${id}) on conflict do nothing`;
      res.status(200).json(await view(id));
      return;
    }
    if (!g) { res.status(409).json({ error: "no_group" }); return; }

    if (b.action === "leave") {
      await db.begin(async tx => {
        await tx`delete from shared_events where group_id = ${g.id} and assignee = ${id}`;
        await tx`delete from share_members where user_id = ${id}`;
        const [{ n }] = await tx`select count(*)::int n from share_members where group_id = ${g.id}`;
        if (!n) await tx`delete from share_groups where id = ${g.id}`;
      });
      res.status(200).json({ group: null, events: [] });
      return;
    }
    if (b.action === "newcode") {
      for (let i = 0; i < 5; i++) {
        try { await db`update share_groups set invite_code = ${newCode()} where id = ${g.id}`; break; }
        catch (e) { if (e.code !== "23505") throw e; }
      }
      res.status(200).json(await view(id));
      return;
    }
    if (b.action === "add" || b.action === "upsert") {
      const list = (b.action === "add" ? b.events : [b.event]);
      if (!Array.isArray(list) || !list.length || list.length > 100) { res.status(400).json({ error: "bad_events" }); return; }
      const memberIds = new Map((await membersOf(g.id)).map(m => [m.username, m.id]));
      const rows = list.map(e => toRow(e, g.id, id, memberIds));
      if (rows.some(r => !r)) { res.status(400).json({ error: "bad_event" }); return; }
      await db`insert into shared_events ${db(rows)} on conflict (id) do update set
        assignee = excluded.assignee, date = excluded.date, start_time = excluded.start_time, end_time = excluded.end_time, title = excluded.title,
        memo = excluded.memo, priority = excluded.priority, color = excluded.color, icon = excluded.icon, updated_at = now()
        where shared_events.group_id = excluded.group_id`;
      res.status(200).json(await view(id));
      return;
    }
    if (b.action === "delete") {
      await db`delete from shared_events where id = ${str(b.id, 40)} and group_id = ${g.id}`;
      res.status(200).json(await view(id));
      return;
    }
    res.status(400).json({ error: "action" });
  } catch (e) { console.error(e); res.status(500).json({ error: "server_error" }); }
}
