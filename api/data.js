// 로그인한 사용자의 일정 데이터 불러오기(GET) · 저장하기(PUT)
import { redis, readToken, body } from "./_lib.js";

const MAX_BYTES = 300_000;

export default async function handler(req, res) {
  const u = readToken(req);
  if (!u) { res.status(401).json({ error: "login_required" }); return; }
  try {
    if (req.method === "GET") {
      const raw = await redis("GET", `data:${u}`);
      res.status(200).json({ state: raw ? JSON.parse(raw) : null });
      return;
    }
    if (req.method === "PUT") {
      const state = body(req).state;
      if (!state || typeof state !== "object") { res.status(400).json({ error: "bad_state" }); return; }
      const json = JSON.stringify(state);
      if (json.length > MAX_BYTES) { res.status(413).json({ error: "too_large" }); return; }
      await redis("SET", `data:${u}`, json);
      res.status(200).json({ ok: true, at: Date.now() });
      return;
    }
    res.status(405).json({ error: "method" });
  } catch (e) {
    res.status(500).json({ error: "server_error" });
  }
}
