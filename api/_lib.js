// 공용 도우미: Supabase(PostgreSQL), Redis(임시 데이터), 비밀번호 해시, 로그인 토큰
// 파일 이름이 _로 시작해서 Vercel이 API 경로로 노출하지 않습니다.
import crypto from "node:crypto";
import postgres from "postgres";

// 영구 데이터: Supabase PostgreSQL (풀러 연결, 함수 하나당 연결 1개)
let _sql = null;
export function sql() {
  if (!_sql) _sql = postgres(process.env.POSTGRES_URL.split("?")[0], { ssl: { rejectUnauthorized: false }, prepare: false, max: 1, idle_timeout: 20, connect_timeout: 10 });
  return _sql;
}
export async function userId(username) {
  const [r] = await sql()`select id from users where username = ${username}`;
  return r?.id || null;
}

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

// ---------- 웹 푸시 ----------
import webpush from "web-push";
let vapidReady = false;
function vapid() {
  if (!vapidReady) {
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || `https://${publicHost()}`, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    vapidReady = true;
  }
  return webpush;
}
export const publicHost = () => process.env.PUBLIC_HOST || process.env.VERCEL_PROJECT_PRODUCTION_URL || "haru-planner-six.vercel.app";

// 사용자의 모든 기기로 알림 보내기. 만료된 구독은 지움. 보낸 기기 수를 돌려줌
export async function pushToUser(username, payload) {
  const rows = await sql()`select d.endpoint, d.p256dh, d.auth from push_devices d join users u on u.id = d.user_id where u.username = ${username}`;
  let sent = 0;
  for (const r of rows) {
    const sub = { endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } };
    try { await vapid().sendNotification(sub, JSON.stringify(payload), { TTL: 600, urgency: "high" }); sent++; }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await sql()`delete from push_devices where endpoint = ${r.endpoint}`; }
  }
  return sent;
}
