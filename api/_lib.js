// 공용 도우미: Redis(Upstash REST), 비밀번호 해시, 로그인 토큰
// 파일 이름이 _로 시작해서 Vercel이 API 경로로 노출하지 않습니다.
import crypto from "node:crypto";

export async function redis(...cmd) {
  const r = await fetch(process.env.KV_REST_API_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.KV_REST_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error("redis: " + (j.error || r.status));
  return j.result;
}

export function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}
export function checkPassword(password, salt, hash) {
  const a = Buffer.from(crypto.scryptSync(password, salt, 64).toString("hex"));
  const b = Buffer.from(String(hash));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const b64 = s => Buffer.from(s).toString("base64url");
const sign = data => crypto.createHmac("sha256", process.env.AUTH_SECRET).update(data).digest("base64url");
const TOKEN_DAYS = 30;

export function makeToken(username) {
  const payload = b64(JSON.stringify({ u: username, exp: Date.now() + TOKEN_DAYS * 864e5 }));
  return payload + "." + sign(payload);
}
export function readToken(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || "");
  if (!m || !process.env.AUTH_SECRET) return null;
  const [payload, sig] = m[1].split(".");
  if (!payload || !sig) return null;
  const want = Buffer.from(sign(payload)), got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try {
    const { u, exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
    return typeof u === "string" && exp > Date.now() ? u : null;
  } catch { return null; }
}

export function body(req) {
  if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch { return {}; } }
  return req.body || {};
}
export const clientIp = req => String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";

// 고정 시간 창 횟수 제한. 넘으면 false
export async function allow(key, max, seconds) {
  const n = await redis("INCR", key);
  if (n === 1) await redis("EXPIRE", key, seconds);
  return n <= max;
}
