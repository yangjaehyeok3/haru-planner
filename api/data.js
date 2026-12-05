// 로그인한 사용자의 데이터 불러오기(GET) · 저장하기(PUT)
// 앱은 하루 상태를 한 덩어리로 다루고, 서버가 Supabase 테이블(events, tasks, task_blocks, day_logs, profiles)로 나눠 저장합니다.
import { sql, userId, readToken, body } from "./_lib.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/, TIME = /^\d{2}:\d{2}$/;
const str = (v, n) => String(v ?? "").slice(0, n);
const intOr = (v, d) => Number.isFinite(+v) ? Math.round(+v) : d;
// 앱: undefined = 기본값 따름, null = 알림 끔, 숫자 = 몇 분 전  →  DB: null / -1 / 숫자
const remindToDb = v => v === undefined ? null : v === null ? -1 : Math.max(0, Math.min(1440, intOr(v, 0)));
const remindFromDb = v => v === null ? undefined : v === -1 ? null : v;
const WD = ["일", "월", "화", "수", "목", "금", "토"];
const COLORS = ["pink", "orange", "yellow", "green", "teal", "blue", "purple", "gray"];
const CARRY = ["now", "last", "next", "drop"];
const colorOk = v => COLORS.includes(v) ? v : null;
const iconOk = v => typeof v === "string" && /^[a-z0-9-]{1,24}$/.test(v) ? v : null;
const PEAK = { morning: "오전(5–12시)", afternoon: "오후(12–17시)", evening: "저녁(17–22시)", night: "밤(22시 이후)" };

async function loadState(id) {
  const db = sql();
  const [[p], events, tasks, blocks, days] = await Promise.all([
    db`select *, to_char(day_start,'HH24:MI') ds, to_char(day_end,'HH24:MI') de, to_char(free_wake,'HH24:MI') fw, to_char(earliest_wake,'HH24:MI') ew from profiles where user_id = ${id}`,
    db`select id, to_char(date,'YYYY-MM-DD') date, to_char(start_time,'HH24:MI') s, to_char(end_time,'HH24:MI') e, title, kind, memo, remind_min, original_time, series_id, color, icon, priority from events where user_id = ${id}`,
    db`select id, title, est_min, priority, to_char(due_date,'YYYY-MM-DD') due, memo, remind_min, done_at, feel, carry_count, archived_at, created_at, color, icon, memo_only from tasks where user_id = ${id}`,
    db`select task_id, to_char(date,'YYYY-MM-DD') date, to_char(start_time,'HH24:MI') s, to_char(end_time,'HH24:MI') e, placed_by from task_blocks where user_id = ${id} order by date, start_time`,
    db`select to_char(date,'YYYY-MM-DD') date, breakfast, plan_tip from day_logs where user_id = ${id}`,
  ]);
  const plans = {}, breakfast = {};
  for (const b of blocks) {
    const pl = plans[b.date] ||= { blocks: [], unscheduled: [], by: b.placed_by, tip: "" };
    pl.blocks.push({ taskId: b.task_id, start: b.s, end: b.e });
    if (b.placed_by === "AI") pl.by = "AI";
  }
  for (const d of days) {
    if (d.breakfast !== null) breakfast[d.date] = d.breakfast;
    if (d.plan_tip && plans[d.date]) plans[d.date].tip = d.plan_tip;
  }
  const empty = !events.length && !tasks.length;
  return {
    empty,
    state: {
      v: 1,
      events: events.map(e => ({ id: e.id, date: e.date, title: e.title, start: e.s, end: e.e, kind: e.kind, memo: e.memo, remind: remindFromDb(e.remind_min), changed: !!e.original_time, orig: e.original_time || undefined, series: e.series_id || undefined, color: e.color || undefined, icon: e.icon || undefined, priority: e.priority })),
      tasks: tasks.map(t => ({ id: t.id, title: t.title, minutes: t.est_min, priority: t.priority, due: t.due, memo: t.memo, remind: remindFromDb(t.remind_min),
        done: !!t.done_at, doneAt: t.done_at ? +t.done_at : null, feel: t.feel || undefined, carry: t.carry_count, archivedAt: t.archived_at ? +t.archived_at : null, createdAt: +t.created_at,
        color: t.color || undefined, icon: t.icon || undefined, memoOnly: t.memo_only || undefined })),
      plans, breakfast,
      settings: p ? {
        prep: p.prep_min, travel: p.travel_min, meal: p.breakfast_min, defaultBreakfast: p.default_breakfast,
        dayStart: p.ds, dayEnd: p.de, free: p.fw, earliest: p.ew, autoPlan: p.auto_plan, notify: p.notify, wakeNotify: p.wake_notify,
        eventRemind: p.event_remind_min, taskRemind: p.task_remind_min, tz: p.timezone, cleanupStale: p.cleanup_stale, staleDays: p.stale_days,
        theme: p.theme || null, colorBy: p.color_by, carry: { 1: p.carry_high, 2: p.carry_mid, 3: p.carry_low }, dueNotify: p.due_notify,
      } : undefined,
    },
  };
}

// 쌓인 기록에서 배운 것: 시간 보정 배율, 집중 시간대, 아침을 자주 건너뛰는 요일, 자주 미루는 일
async function learn(id) {
  const db = sql();
  const [[f], peaks, skips, [c]] = await Promise.all([
    db`select count(*)::int n, avg(case feel when 'shorter' then 0.8 when 'same' then 1.0 when 'longer' then 1.3 end) a
       from (select feel from tasks where user_id = ${id} and feel is not null order by done_at desc limit 30) s`,
    db`select case when h >= 5 and h < 12 then 'morning' when h >= 12 and h < 17 then 'afternoon' when h >= 17 and h < 22 then 'evening' else 'night' end b, count(*)::int n
       from (select extract(hour from t.done_at at time zone p.timezone)::int h from tasks t join profiles p on p.user_id = t.user_id
             where t.user_id = ${id} and t.done_at is not null order by t.done_at desc limit 40) s group by 1 order by 2 desc`,
    db`select extract(dow from date)::int d, count(*)::int n, sum(case when breakfast then 0 else 1 end)::int skip
       from day_logs where user_id = ${id} and breakfast is not null group by 1`,
    db`select count(*)::int n from tasks where user_id = ${id} and done_at is null and carry_count >= 2`,
  ]);
  const doneN = peaks.reduce((n, r) => n + r.n, 0);
  const factor = f.n >= 3 ? Math.round(Number(f.a) * 100) / 100 : 1;
  const peak = doneN >= 5 ? peaks[0].b : null;
  const skipDays = skips.filter(r => r.n >= 2 && r.skip / r.n >= 0.6).map(r => WD[r.d]);
  await db`update profiles set duration_factor = ${factor}, focus_peak = ${peak}, updated_at = now() where user_id = ${id}`;
  return {
    factor, feelCount: f.n, peak, peakLabel: peak ? PEAK[peak] : null, doneCount: doneN, skipDays, oftenCarried: c.n,
  };
}

export async function saveState(id, s) {
  const st = s.settings || {};
  const events = (Array.isArray(s.events) ? s.events : []).slice(0, 2000)
    .filter(e => e && typeof e.id === "string" && DATE.test(e.date) && TIME.test(e.start) && TIME.test(e.end) && e.end > e.start)
    .map(e => ({ id: str(e.id, 40), user_id: id, date: e.date, start_time: e.start, end_time: e.end, title: str(e.title, 80) || "일정",
      kind: e.kind === "sudden" ? "sudden" : "fixed", memo: str(e.memo, 500), remind_min: remindToDb(e.remind), original_time: e.changed ? str(e.orig, 40) || null : null, series_id: typeof e.series === "string" ? str(e.series, 40) : null,
      color: colorOk(e.color), icon: iconOk(e.icon), priority: [1, 2, 3].includes(+e.priority) ? +e.priority : 2 }));
  const tasks = (Array.isArray(s.tasks) ? s.tasks : []).slice(0, 1000)
    .filter(t => t && typeof t.id === "string")
    .map(t => ({ id: str(t.id, 40), user_id: id, title: str(t.title, 80) || "할 일", est_min: Math.max(5, Math.min(600, intOr(t.minutes, 60))),
      priority: [1, 2, 3].includes(+t.priority) ? +t.priority : 2, due_date: DATE.test(t.due || "") ? t.due : null, memo: str(t.memo, 500), remind_min: remindToDb(t.remind),
      done_at: t.done ? new Date(Number.isFinite(t.doneAt) ? t.doneAt : Date.now()) : null, feel: ["shorter", "same", "longer"].includes(t.feel) ? t.feel : null,
      carry_count: Math.max(0, intOr(t.carry, 0)), archived_at: Number.isFinite(t.archivedAt) ? new Date(t.archivedAt) : null, created_at: new Date(Number.isFinite(t.createdAt) ? t.createdAt : Date.now()),
      color: colorOk(t.color), icon: iconOk(t.icon), memo_only: !!t.memoOnly && !t.due }));
  const taskIds = new Set(tasks.map(t => t.id));
  const blocks = [], days = new Map();
  for (const [date, pl] of Object.entries(s.plans && typeof s.plans === "object" ? s.plans : {})) {
    if (!DATE.test(date)) continue;
    for (const b of (pl?.blocks || []).slice(0, 50)) if (taskIds.has(b.taskId) && TIME.test(b.start) && TIME.test(b.end) && b.end > b.start)
      blocks.push({ user_id: id, task_id: b.taskId, date, start_time: b.start, end_time: b.end, placed_by: pl.by === "AI" ? "AI" : "자동" });
    if (pl?.tip) days.set(date, { user_id: id, date, breakfast: null, plan_tip: str(pl.tip, 300) });
  }
  for (const [date, v] of Object.entries(s.breakfast && typeof s.breakfast === "object" ? s.breakfast : {})) {
    if (!DATE.test(date)) continue;
    const d = days.get(date) || { user_id: id, date, breakfast: null, plan_tip: null };
    d.breakfast = !!v; days.set(date, d);
  }
  const t = v => (TIME.test(v || "") ? v : null);
  const carry = (k, d) => CARRY.includes(st.carry?.[k]) ? st.carry[k] : d;
  await sql().begin(async tx => {
    await tx`update profiles set
      prep_min = ${Math.max(0, intOr(st.prep, 30))}, travel_min = ${Math.max(0, intOr(st.travel, 30))}, breakfast_min = ${Math.max(0, intOr(st.meal, 20))},
      default_breakfast = ${st.defaultBreakfast !== false}, day_start = ${t(st.dayStart) || "08:00"}, day_end = ${t(st.dayEnd) || "23:00"},
      free_wake = ${t(st.free) || "08:30"}, earliest_wake = ${t(st.earliest) || "05:30"}, auto_plan = ${st.autoPlan !== false}, notify = ${!!st.notify},
      wake_notify = ${st.wakeNotify !== false}, event_remind_min = ${st.eventRemind == null ? null : intOr(st.eventRemind, 10)},
      task_remind_min = ${st.taskRemind == null ? null : intOr(st.taskRemind, 0)}, timezone = ${str(st.tz, 60) || "Asia/Seoul"}, cleanup_stale = ${st.cleanupStale !== false}, stale_days = ${[3, 5, 7].includes(+st.staleDays) ? +st.staleDays : 3},
      theme = ${["basic", "pastel", "dark"].includes(st.theme) ? st.theme : null}, color_by = ${st.colorBy === "priority" ? "priority" : "type"},
      carry_high = ${carry(1, "now")}, carry_mid = ${carry(2, "last")}, carry_low = ${carry(3, "next")}, due_notify = ${st.dueNotify !== false}, updated_at = now()
      where user_id = ${id}`;
    // 지운 것 지우기 → 있는 것 덮어쓰기 (다른 사용자의 id는 건드리지 않음)
    await tx`delete from events where user_id = ${id} and not (id = any(${events.map(e => e.id)}::text[]))`;
    if (events.length) await tx`insert into events ${tx(events)} on conflict (id) do update set
      date = excluded.date, start_time = excluded.start_time, end_time = excluded.end_time, title = excluded.title, kind = excluded.kind,
      memo = excluded.memo, remind_min = excluded.remind_min, original_time = excluded.original_time, series_id = excluded.series_id,
      color = excluded.color, icon = excluded.icon, priority = excluded.priority where events.user_id = excluded.user_id`;
    await tx`delete from task_blocks where user_id = ${id}`;
    await tx`delete from tasks where user_id = ${id} and not (id = any(${tasks.map(x => x.id)}::text[]))`;
    if (tasks.length) await tx`insert into tasks ${tx(tasks)} on conflict (id) do update set
      title = excluded.title, est_min = excluded.est_min, priority = excluded.priority, due_date = excluded.due_date, memo = excluded.memo,
      remind_min = excluded.remind_min, done_at = excluded.done_at, feel = excluded.feel, carry_count = excluded.carry_count, archived_at = excluded.archived_at,
      color = excluded.color, icon = excluded.icon, memo_only = excluded.memo_only where tasks.user_id = excluded.user_id`;
    const mine = new Set((await tx`select id from tasks where user_id = ${id}`).map(r => r.id));
    const myBlocks = blocks.filter(b => mine.has(b.task_id));
    if (myBlocks.length) await tx`insert into task_blocks ${tx(myBlocks)}`;
    await tx`delete from day_logs where user_id = ${id}`;
    if (days.size) await tx`insert into day_logs ${tx([...days.values()])}`;
  });
}

export default async function handler(req, res) {
  const u = readToken(req);
  if (!u) { res.status(401).json({ error: "login_required" }); return; }
  try {
    const id = await userId(u);
    if (!id) { res.status(401).json({ error: "login_required" }); return; }
    if (req.method === "GET") {
      const { state, empty } = await loadState(id);
      const insights = await learn(id);
      res.status(200).json({ state: empty && !state.settings ? null : state, empty, insights });
      return;
    }
    if (req.method === "PUT") {
      const state = body(req).state;
      if (!state || typeof state !== "object") { res.status(400).json({ error: "bad_state" }); return; }
      if (JSON.stringify(state).length > 600_000) { res.status(413).json({ error: "too_large" }); return; }
      await saveState(id, state);
      res.status(200).json({ ok: true, at: Date.now() });
      return;
    }
    res.status(405).json({ error: "method" });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "server_error" });
  }
}
