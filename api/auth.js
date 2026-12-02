// 로그인 · 회원가입 · 로그인 확인
import { sql, hashPassword, checkPassword, makeToken, readToken, body, clientIp, allow } from "./_lib.js";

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
      const created = await sql().begin(async tx => {
        const [u] = await tx`insert into users (username, password_hash, password_salt) values (${username}, ${hash}, ${salt}) on conflict (username) do nothing returning id`;
        if (!u) return false;
        await tx`insert into profiles (user_id, event_remind_min, task_remind_min) values (${u.id}, 10, 0)`;
        return true;
      });
      if (!created) { res.status(409).json({ error: "taken" }); return; }
      res.status(200).json({ token: makeToken(username), username });
      return;
    }

    const [user] = await sql()`select password_hash, password_salt from users where username = ${username}`;
    if (!user || !checkPassword(password, user.password_salt, user.password_hash)) { res.status(401).json({ error: "wrong" }); return; }
    res.status(200).json({ token: makeToken(username), username });
  } catch (e) {
    res.status(500).json({ error: "server_error" });
  }
}
