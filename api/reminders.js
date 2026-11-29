// 앱이 만든 알림 목록(앞으로 6일)을 받아 정해진 시각에 QStash로 예약
import { Client } from "@upstash/qstash";
import { redis, readToken, body, publicHost } from "./_lib.js";

const MAX = 80, HORIZON = 6.5 * 864e5;
const qstash = () => new Client({ token: process.env.QSTASH_TOKEN, baseUrl: process.env.QSTASH_URL });
const clip = (v, n) => String(v ?? "").slice(0, n);

export default async function handler(req, res) {
  const u = readToken(req);
  if (!u) { res.status(401).json({ error: "login_required" }); return; }
  if (req.method !== "PUT") { res.status(405).json({ error: "method" }); return; }
  const now = Date.now();
  const list = (Array.isArray(body(req).reminders) ? body(req).reminders : [])
    .filter(r => r && typeof r.key === "string" && /^[\w:.-]{1,80}$/.test(r.key) && Number.isFinite(r.at) && r.at > now + 20e3 && r.at < now + HORIZON)
    .slice(0, MAX)
    .map(r => ({ key: r.key, at: Math.round(r.at), title: clip(r.title, 80), body: clip(r.body, 160) }));
  try {
    const map = Object.fromEntries(list.map(r => [r.key, r]));
    await redis("SET", `rem:${u}`, JSON.stringify(map), "EX", 8 * 86400);
    // 처음 보는 알림만 예약 (키에 시각이 들어 있어 시간이 바뀌면 새 키가 됨)
    let scheduled = 0;
    const q = qstash();
    for (const r of list) {
      const fresh = await redis("SET", `remsched:${u}:${r.key}`, "1", "NX", "EX", 8 * 86400);
      if (fresh !== "OK") continue;
      try {
        await q.publishJSON({ url: `https://${publicHost()}/api/notify`, body: { u, key: r.key }, notBefore: Math.floor(r.at / 1000), retries: 2, label: "reminder" });
        scheduled++;
      } catch (e) { await redis("DEL", `remsched:${u}:${r.key}`); }
    }
    res.status(200).json({ ok: true, active: list.length, scheduled });
  } catch (e) { res.status(500).json({ error: "server_error" }); }
}
