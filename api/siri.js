// 시리·아이폰 단축어 연결
// - 앱(로그인 토큰): 연결 키 만들기/끊기, 시리로 넣은 항목(받은 편지함) 가져가기
// - 단축어(연결 키): do=brief 오늘 일정 브리핑 · do=add 말로 일정/할 일 추가 · do=wake 기상 시간(HH:MM)
// 시리로 넣은 항목은 바로 DB에 쓰지 않고 임시 함(Redis)에 두었다가, 앱이 열릴 때 앱 데이터에 합쳐 저장합니다.
// (앱이 가진 데이터가 기준이라, 서로 덮어써서 사라지는 일이 없게)
import crypto from "node:crypto";
import { sql, userId, readToken, body, redis, allow, clientIp } from "./_lib.js";
import { askAI } from "./ai.js";

const WD = ["일", "월", "화", "수", "목", "금", "토"];
const DATE = /^\d{4}-\d{2}-\d{2}$/, TIME = /^\d{2}:\d{2}$/;
const hashKey = k => crypto.createHash("sha256").update(String(k)).digest("hex");
const clip = (v, n) => String(v ?? "").slice(0, n);
const toMin = t => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ""); return m ? +m[1] * 60 + +m[2] : NaN; };
const pad = n => String(n).padStart(2, "0");
const fromMin = m => { m = Math.max(0, Math.min(1439, Math.round(m))); return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`; };
const addDays = (d, n) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const wdOf = d => WD[new Date(d + "T00:00:00Z").getUTCDay()];
// 말로 읽기 좋은 시간: 오전 7시 40분, 오후 1시 30분
function speak(hhmm) {
  const m = toMin(hhmm); if (!Number.isFinite(m)) return hhmm;
  const h = Math.floor(m / 60), mi = m % 60;
  const ap = h < 12 ? "오전" : "오후", h12 = h % 12 === 0 ? 12 : h % 12;
  return `${ap} ${h12}시${mi ? ` ${mi}분` : ""}`;
}
function nowIn(tz) {
  let parts;
  try { parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()); }
  catch { return nowIn("Asia/Seoul"); }
  const g = t => parts.find(p => p.type === t)?.value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, min: +g("hour") * 60 + +g("minute") };
}
// 받침에 맞는 조사: 을/를
const eul = w => { const c = String(w).trim().slice(-1).charCodeAt(0); return c >= 0xAC00 && c <= 0xD7A3 && (c - 0xAC00) % 28 ? "을" : "를"; };
const sayDate = d => `${+d.slice(5, 7)}월 ${+d.slice(8, 10)}일 ${wdOf(d)}요일`;

function send(res, status, msg) {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(status).send(msg);
}
async function readInbox(u) { try { return JSON.parse((await redis("GET", `inbox:${u}`)) || "[]"); } catch { return []; } }
const writeInbox = (u, list) => redis("SET", `inbox:${u}`, JSON.stringify(list.slice(-50)), "EX", 30 * 86400);

// 그날 일정·할 일·기상 시간 (앱의 기상 계산과 같은 식)
async function dayInfo(p, date, inbox) {
  const db = sql();
  const [events, blocks, [log]] = await Promise.all([
    // 내 일정 + 함께 쓰는 일정 중 ‘함께’이거나 나에게 정해진 것
    db`select title, to_char(start_time,'HH24:MI') s, to_char(end_time,'HH24:MI') e from events where user_id = ${p.user_id} and date = ${date}
       union all
       select e.title, to_char(e.start_time,'HH24:MI'), to_char(e.end_time,'HH24:MI') from shared_events e join share_members m on m.group_id = e.group_id
       where m.user_id = ${p.user_id} and e.date = ${date} and (e.assignee is null or e.assignee = ${p.user_id})`,
    db`select t.title, to_char(b.start_time,'HH24:MI') s, to_char(b.end_time,'HH24:MI') e from task_blocks b join tasks t on t.id = b.task_id
       where b.user_id = ${p.user_id} and b.date = ${date} and t.done_at is null order by b.start_time`,
    db`select breakfast from day_logs where user_id = ${p.user_id} and date = ${date}`,
  ]);
  const evs = [...events, ...inbox.filter(x => x.type === "event" && x.date === date).map(x => ({ title: x.title, s: x.start, e: x.end }))]
    .sort((a, b) => toMin(a.s) - toMin(b.s));
  const bf = log?.breakfast ?? p.default_breakfast;
  const meal = bf ? p.breakfast_min : 0;
  // 앱과 같은 식: 첫 일정 − 이동 − 준비 − (아침식사), 일정 없는 날은 정해 둔 시간
  let wake = evs.length ? toMin(evs[0].s) - p.travel_min - p.prep_min - meal : toMin(p.fw);
  wake = Math.max(wake, toMin(p.ew));
  // 할 일은 여러 칸으로 나뉠 수 있어 제목별로 첫 칸만
  const seen = new Set(), tasks = blocks.filter(b => !seen.has(b.title) && seen.add(b.title));
  return { evs, tasks, wake: fromMin(wake), bf };
}

async function brief(p, inbox, which) {
  const now = nowIn(p.timezone);
  const date = which === "tomorrow" ? addDays(now.date, 1) : now.date;
  const info = await dayInfo(p, date, inbox);
  const isToday = date === now.date;
  const items = [...info.evs.map(e => ({ s: e.s, e: e.e, t: e.title })), ...info.tasks.map(b => ({ s: b.s, e: b.e, t: b.title, task: true }))]
    .filter(x => !isToday || toMin(x.e) > now.min)
    .sort((a, b) => toMin(a.s) - toMin(b.s));
  const head = isToday ? (now.min > toMin(info.wake) + 60 ? "오늘 남은 일정" : "오늘 일정") : "내일 일정";
  const lines = [`${sayDate(date)}이에요.`];
  if (!items.length) lines.push(`${head}은 없어요.`);
  else {
    const list = items.slice(0, 8).map(x => `${speak(x.s)} ${x.task ? "할 일 " : ""}${x.t}`);
    lines.push(`${head}은 ${items.length}개예요. ${list.join(", ")}${items.length > 8 ? ` 외 ${items.length - 8}개` : ""}.`);
  }
  if (!isToday || now.min < toMin(info.wake)) lines.push(`기상은 ${speak(info.wake)}, ${info.bf ? "아침 먹는 날" : "아침 건너뛰는 날"}이에요.`);
  else {
    const t = nowIn(p.timezone), tmr = await dayInfo(p, addDays(t.date, 1), inbox);
    lines.push(`내일 기상은 ${speak(tmr.wake)}이에요.`);
  }
  const [{ n }] = await sql()`select count(*)::int n from tasks where user_id = ${p.user_id} and done_at is null and archived_at is null and memo_only = false
    and not exists (select 1 from task_blocks b where b.task_id = tasks.id and b.date >= ${now.date})`;
  if (n) lines.push(`아직 시간을 안 정한 할 일이 ${n}개 있어요.`);
  const waiting = inbox.length;
  if (waiting) lines.push(`시리로 넣은 ${waiting}개는 앱을 열면 반영돼요.`);
  return lines.join(" ");
}

function addPrompt(text, now) {
  return `오늘은 ${now.date} (${wdOf(now.date)}요일), 지금은 ${fromMin(now.min)}야. 사용자가 시리에게 이렇게 말했어:
"""${clip(text, 300)}"""
특정 시각이 있는 약속·수업·회의 같은 것이면 일정(event), 시각 없이 해야 하는 일이면 할 일(task)로 정리해.
일정: 날짜가 없으면 오늘(이미 지난 시각이면 내일), 끝 시간이 없으면 1시간. 오전/오후가 애매하면 상식적으로.
할 일: 걸리는 시간을 모르면 60분. 마감 날짜가 말에 있으면 due, 없으면 null. "급해", "중요해"가 있으면 priority 1, 아니면 2.
JSON만 답해:
{"type":"event","title":"짧은 제목","date":"YYYY-MM-DD","start":"HH:MM","end":"HH:MM"}
또는
{"type":"task","title":"짧은 제목","minutes":60,"due":null,"priority":2}`;
}

async function addByVoice(p, u, text, inbox) {
  const now = nowIn(p.timezone);
  const r = await askAI(addPrompt(text, now));
  const d = r.data || {};
  const id = crypto.randomBytes(5).toString("hex");
  let item;
  if (d.type === "event" && DATE.test(d.date) && TIME.test(d.start)) {
    const s = toMin(d.start), e = TIME.test(d.end) && toMin(d.end) > s ? toMin(d.end) : s + 60;
    item = { id, type: "event", title: clip(d.title, 60) || "일정", date: d.date, start: fromMin(s), end: fromMin(e) };
  } else {
    item = { id, type: "task", title: clip(d.title || text, 60) || "할 일", minutes: Math.min(600, Math.max(10, Math.round(+d.minutes || 60))),
      due: DATE.test(d.due || "") ? d.due : null, priority: [1, 2, 3].includes(+d.priority) ? +d.priority : 2 };
  }
  item.at = Date.now();
  await writeInbox(u, [...inbox, item]);
  if (item.type === "event") {
    const rel = item.date === now.date ? "오늘" : item.date === addDays(now.date, 1) ? "내일" : sayDate(item.date);
    return `${rel} ${speak(item.start)}에 ‘${item.title}’ 일정을 넣었어요.`;
  }
  return `할 일 ‘${item.title}’${eul(item.title)} 넣었어요. 앱을 열면 AI가 빈 시간에 배치해요.`;
}

export default async function handler(req, res) {
  const b = body(req), q = req.query || {};
  // ---- 앱에서 (로그인 토큰) ----
  const u = readToken(req);
  if (u) {
    try {
      const id = await userId(u);
      if (!id) { res.status(401).json({ error: "login_required" }); return; }
      if (req.method === "GET") {
        const [p] = await sql()`select connect_key_at from profiles where user_id = ${id}`;
        res.status(200).json({ hasKey: !!p?.connect_key_at, keyAt: p?.connect_key_at ? +p.connect_key_at : null, inbox: await readInbox(u) });
        return;
      }
      if (b.action === "newkey") {
        const key = crypto.randomBytes(18).toString("base64url");
        await sql()`update profiles set connect_key_hash = ${hashKey(key)}, connect_key_at = now() where user_id = ${id}`;
        res.status(200).json({ key });
        return;
      }
      if (b.action === "revoke") {
        await sql()`update profiles set connect_key_hash = null, connect_key_at = null where user_id = ${id}`;
        res.status(200).json({ ok: true });
        return;
      }
      if (b.action === "ack") {
        const ids = new Set((Array.isArray(b.ids) ? b.ids : []).map(String));
        const left = (await readInbox(u)).filter(x => !ids.has(String(x.id)));
        if (left.length) await writeInbox(u, left); else await redis("DEL", `inbox:${u}`);
        res.status(200).json({ ok: true, left: left.length });
        return;
      }
      res.status(400).json({ error: "action" });
    } catch (e) { console.error(e); res.status(500).json({ error: "server_error" }); }
    return;
  }

  // ---- 단축어에서 (연결 키) ----
  const key = clip(q.key || b.key, 100);
  const what = clip(q.do || b.do, 10);
  if (!key) { send(res, 401, "연결 키가 없어요. 2-morrow 앱 설정 → 시리·단축어에서 주소를 복사해 주세요."); return; }
  try {
    if (!(await allow(`rl:siri:ip:${clientIp(req)}`, 120, 3600))) { send(res, 429, "요청이 너무 많아요. 잠시 뒤에 다시 해 주세요."); return; }
    const [p] = await sql()`select p.*, u.username, to_char(p.free_wake,'HH24:MI') fw, to_char(p.earliest_wake,'HH24:MI') ew
      from profiles p join users u on u.id = p.user_id where p.connect_key_hash = ${hashKey(key)}`;
    if (!p) { send(res, 401, "연결 키가 맞지 않아요. 2-morrow 앱 설정에서 새 주소를 복사해 주세요."); return; }
    const inbox = await readInbox(p.username);
    if (what === "brief") { send(res, 200, await brief(p, inbox, clip(q.day || b.day, 10))); return; }
    if (what === "wake") {
      const now = nowIn(p.timezone);
      let which = clip(q.day || b.day, 10);
      if (!which) { const today = await dayInfo(p, now.date, inbox); which = now.min < toMin(today.wake) ? "today" : "tomorrow"; }
      const info = await dayInfo(p, which === "today" ? now.date : addDays(now.date, 1), inbox);
      send(res, 200, info.wake);
      return;
    }
    if (what === "add") {
      const text = clip(q.text || b.text || b.input, 300).trim();
      if (!text) { send(res, 400, "무엇을 넣을지 말해 주세요. 예: 내일 오후 3시 팀플 회의"); return; }
      if (!(await allow(`rl:siri:add:${p.username}:${nowIn(p.timezone).date}`, 60, 86400))) { send(res, 429, "오늘은 시리로 더 넣을 수 없어요. 앱에서 넣어 주세요."); return; }
      send(res, 200, await addByVoice(p, p.username, text, inbox));
      return;
    }
    send(res, 400, "do는 brief, add, wake 중 하나예요.");
  } catch (e) { console.error(e); send(res, 500, "지금은 2-morrow에 연결할 수 없어요. 잠시 뒤에 다시 해 주세요."); }
}
