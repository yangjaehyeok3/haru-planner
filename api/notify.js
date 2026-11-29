// QStash가 알림 시각에 부르는 곳. 서명을 확인하고, 아직 유효한 알림이면 푸시를 보냄
import { Receiver } from "@upstash/qstash";
import { redis, pushToUser, publicHost } from "./_lib.js";

export async function POST(request) {
  const raw = await request.text();
  const receiver = new Receiver({ currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY, nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY, devMode: false });
  try {
    await receiver.verify({ signature: request.headers.get("upstash-signature") || "", body: raw, url: `https://${publicHost()}/api/notify`, clockTolerance: 5 });
  } catch { return new Response("bad signature", { status: 401 }); }
  let msg; try { msg = JSON.parse(raw); } catch { return new Response("bad body", { status: 400 }); }
  const { u, key } = msg || {};
  if (typeof u !== "string" || typeof key !== "string") return new Response("bad body", { status: 400 });
  const map = JSON.parse((await redis("GET", `rem:${u}`)) || "{}");
  const r = map[key];
  // 지웠거나 시간이 바뀐 알림, 너무 늦게 도착한 알림은 보내지 않음
  if (!r || Math.abs(Date.now() - r.at) > 15 * 60e3) return new Response("skip", { status: 200 });
  if ((await redis("SET", `sent:${u}:${key}`, "1", "NX", "EX", 3 * 86400)) !== "OK") return new Response("dup", { status: 200 });
  await pushToUser(u, { title: r.title, body: r.body, tag: key });
  return new Response("ok", { status: 200 });
}
