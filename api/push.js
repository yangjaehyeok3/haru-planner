// 이 기기에서 알림 받기 등록 · 해제 · 테스트
import { sql, userId, readToken, body, pushToUser, allow } from "./_lib.js";

export default async function handler(req, res) {
  if (req.method === "GET") { res.status(200).json({ publicKey: process.env.VAPID_PUBLIC_KEY || "" }); return; }
  const u = readToken(req);
  if (!u) { res.status(401).json({ error: "login_required" }); return; }
  if (req.method !== "POST") { res.status(405).json({ error: "method" }); return; }
  const b = body(req);
  try {
    const id = await userId(u);
    if (!id) { res.status(401).json({ error: "login_required" }); return; }
    if (b.action === "subscribe") {
      const s = b.subscription;
      if (!s || typeof s.endpoint !== "string" || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 1000 || !s.keys?.p256dh || !s.keys?.auth) { res.status(400).json({ error: "bad_subscription" }); return; }
      // 한 기기는 한 계정에만: 다른 계정에 묶여 있었으면 이 계정으로 옮김
      await sql()`insert into push_devices (endpoint, user_id, p256dh, auth) values (${s.endpoint}, ${id}, ${String(s.keys.p256dh)}, ${String(s.keys.auth)})
        on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`;
      res.status(200).json({ ok: true });
      return;
    }
    if (b.action === "unsubscribe") {
      if (typeof b.endpoint === "string") await sql()`delete from push_devices where endpoint = ${b.endpoint} and user_id = ${id}`;
      res.status(200).json({ ok: true });
      return;
    }
    if (b.action === "test") {
      if (!(await allow(`rl:pushtest:${u}`, 10, 3600))) { res.status(429).json({ error: "too_many" }); return; }
      const n = await pushToUser(u, { title: "2-morrow 알림 테스트", body: "이렇게 알림이 와요. 일정과 기상 시간에 맞춰 보내 드릴게요.", tag: "test" });
      res.status(200).json({ devices: n });
      return;
    }
    res.status(400).json({ error: "action" });
  } catch (e) { res.status(500).json({ error: "server_error" }); }
}
