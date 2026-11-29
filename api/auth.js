// 로그인 · 회원가입 · 로그인 확인
import { redis, hashPassword, checkPassword, makeToken, readToken, body, clientIp, allow } from "./_lib.js";

const USER_RE = /^[a-z0-9_]{3,20}$/;

export default async function handler(req, res) {
  if (req.method === "GET") {
    const u = readToken(req);
    if (!u) { res.status(401).json({ error: "login_required" }); return; }
    res.status(200).json({ username: u });
    return;
  }
  if (req.method !== "POST") { res.status(405).json({ error: "method" }); return; }

  const b = body(req);
  const action = b.action;
  const username = String(b.username || "").trim().toLowerCase();
  const password = String(b.password || "");
  if (action !== "login" && action !== "signup") { res.status(400).json({ error: "action" }); return; }
  if (!USER_RE.test(username)) { res.status(400).json({ error: "bad_username" }); return; }
  if (password.length < 6 || password.length > 72) { res.status(400).json({ error: "bad_password" }); return; }

  try {
    const ip = clientIp(req);
    if (!(await allow(`rl:auth:${ip}`, 30, 900))) { res.status(429).json({ error: "too_many" }); return; }

    if (action === "signup") {
      if (!(await allow(`rl:signup:${ip}`, 5, 3600))) { res.status(429).json({ error: "too_many" }); return; }
      const { salt, hash } = hashPassword(password);
      const ok = await redis("SET", `user:${username}`, JSON.stringify({ salt, hash, created: Date.now() }), "NX");
      if (ok !== "OK") { res.status(409).json({ error: "taken" }); return; }
      res.status(200).json({ token: makeToken(username), username });
      return;
    }

    const raw = await redis("GET", `user:${username}`);
    const user = raw ? JSON.parse(raw) : null;
    if (!user || !checkPassword(password, user.salt, user.hash)) { res.status(401).json({ error: "wrong" }); return; }
    res.status(200).json({ token: makeToken(username), username });
  } catch (e) {
    res.status(500).json({ error: "server_error" });
  }
}
