import { readToken, allow, sql } from "./_lib.js";

const PEAK = { morning: "오전(5–12시)", afternoon: "오후(12–17시)", evening: "저녁(17–22시)", night: "밤(22시 이후)" };

// Vercel 서버리스 함수: 브라우저는 일정 데이터만 보내고, 프롬프트와 API 키는 서버에만 있습니다.
// 무료 AI API: Groq(GROQ_API_KEY) 또는 Google Gemini(GEMINI_API_KEY)
const MODELS = (process.env.GEMINI_MODEL || "gemini-flash-latest,gemini-2.5-flash").split(",").map(s => s.trim()).filter(Boolean);

const clip = (v, n) => String(v ?? "").slice(0, n);
const isTime = v => /^\d{2}:\d{2}$/.test(String(v));

function planPrompt(b, me = {}) {
  const factor = Number(me.duration_factor) || 1;
  const events = (Array.isArray(b.events) ? b.events : []).slice(0, 40)
    .map(e => ({ title: clip(e.title, 60), start: clip(e.start, 5), end: clip(e.end, 5) }));
  const gaps = (Array.isArray(b.gaps) ? b.gaps : []).slice(0, 40)
    .filter(g => Array.isArray(g) && isTime(g[0]) && isTime(g[1]));
  const tasks = (Array.isArray(b.tasks) ? b.tasks : []).slice(0, 40).map(t => ({
    id: clip(t.id, 20), title: clip(t.title, 80), minutes: Math.min(600, Math.max(5, Math.round((+t.minutes || 30) * factor / 5) * 5)),
    priority: [1, 2, 3].includes(+t.priority) ? +t.priority : 2, due: t.due ? clip(t.due, 10) : null,
  }));
  return `너는 대학생의 일정 관리 비서야. ${clip(b.date, 10)} (${clip(b.weekday, 1)}요일) 하루에 할 일을 시간표로 배치해 줘.
지금 시각: ${clip(b.now, 20) || "해당 없음(미래 날짜)"}
기상 예정: ${clip(b.wake, 5)}, 활동 종료: ${clip(b.dayEnd, 5)}
고정 일정(이 시간에는 배치 금지): ${JSON.stringify(events)}
배치 가능한 빈 시간대: ${JSON.stringify(gaps)}
할 일 목록(priority 1=높음): ${JSON.stringify(tasks)}
이 사용자에 대해 기록에서 배운 것:
- ${factor !== 1 ? `할 일이 예상보다 평균 ${factor}배 걸려요. 위 minutes에는 이미 반영돼 있어요.` : "아직 시간 보정 기록이 부족해요."}
- ${me.focus_peak ? `할 일을 주로 ${PEAK[me.focus_peak]}에 끝내요. 이 시간대가 집중이 잘 되는 때예요.` : "아직 집중 시간대 기록이 부족해요. 오전·이른 오후를 집중 시간으로 봐요."}
규칙:
- 반드시 빈 시간대 안에만 배치하고 블록끼리 겹치지 않게.
- 중요도 높고 마감이 가까운 일을 이 사용자가 집중이 잘 되는 시간대에 먼저.
- 90분 넘는 일은 쉬는 시간을 두고 나눠도 돼 (같은 id로 여러 블록). 나눈 블록은 하나가 최소 30분 이상이어야 해. 30분보다 짧은 자투리 시간에는 넣지 마.
- 블록 사이에 10분 이상 여유. 점심(12~13시)·저녁(18~19시)은 가능하면 비워 둬.
- "이미 배치된 할 일"도 고정 일정처럼 피해서 배치해.
- 못 넣은 일은 unscheduled에 id로.
JSON만 답해. 다른 말은 쓰지 마:
{"blocks":[{"taskId":"id","start":"HH:MM","end":"HH:MM"}],"unscheduled":["id"],"tip":"이 하루에 대한 한두 문장 한국어 조언"}`;
}

function parsePrompt(b) {
  return `오늘은 ${clip(b.today, 10)} (${clip(b.weekday, 1)}요일), 지금은 ${clip(b.now, 5)}야.
아래 문장에서 일정 하나를 뽑아 줘. 날짜가 없으면 오늘, 끝나는 시간이 없으면 1시간짜리로. 오전/오후가 애매하면 상식적으로 판단해.
문장: """${clip(b.text, 300)}"""
JSON만 답해. 다른 말은 쓰지 마:
{"title":"짧은 제목","date":"YYYY-MM-DD","start":"HH:MM","end":"HH:MM"}`;
}

function extractJson(text) {
  try { return JSON.parse(text); } catch {}
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fence) { try { return JSON.parse(fence[1]); } catch {} }
  const a = text.indexOf("{"), z = text.lastIndexOf("}");
  if (a >= 0 && z > a) { try { return JSON.parse(text.slice(a, z + 1)); } catch {} }
  return null;
}

// Groq 무료 API (OpenAI 호환). GROQ_API_KEY가 있으면 Groq를 먼저 씁니다.
const GROQ_MODELS = (process.env.GROQ_MODEL || "openai/gpt-oss-120b,qwen/qwen3.8-27b,openai/gpt-oss-20b").split(",").map(s => s.trim()).filter(Boolean);
async function groq(prompt) {
  let last = null;
  for (const model of GROQ_MODELS) {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify({ model, temperature: 0.3, max_tokens: 4096, response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }] }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return { ok: true, text: j.choices?.[0]?.message?.content || "" };
    last = { status: r.status, message: j.error?.message || "" };
    if (r.status !== 404 && !/model/i.test(last.message)) break;
  }
  return { ok: false, ...last };
}

async function gemini(prompt) {
  let last = null;
  for (const model of MODELS) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.3, maxOutputTokens: 4096 },
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
      return { ok: true, text, blocked: !text && !!j.promptFeedback?.blockReason };
    }
    last = { status: r.status, message: j.error?.message || "" };
    if (r.status !== 404) break; // 모델 이름이 없을 때만 다음 모델로
  }
  return { ok: false, ...last };
}

// 다른 API(시리 연결)에서도 쓰는 AI 호출: JSON을 돌려주거나 { error } 
export async function askAI(prompt) {
  if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) return { error: "no_key" };
  let out = process.env.GROQ_API_KEY ? await groq(prompt) : { ok: false, status: 0, message: "" };
  if (!out.ok && process.env.GEMINI_API_KEY) out = await gemini(prompt);
  if (!out.ok) return { error: out.status === 429 ? "rate_limited" : "api_error" };
  const data = extractJson(out.text || "");
  return data ? { data } : { error: "invalid_json" };
}

export default async function handler(req, res) {
  if (req.method !== "POST") { res.status(405).json({ error: "POST만 받아요" }); return; }
  const user = readToken(req);
  if (!user) { res.status(401).json({ error: "login_required" }); return; }
  try { if (!(await allow(`rl:ai:${user}:${new Date().toISOString().slice(0, 10)}`, 150, 86400))) { res.status(429).json({ error: "rate_limited" }); return; } } catch {}
  if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) { res.status(503).json({ error: "no_key" }); return; }
  const body = typeof req.body === "string" ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : (req.body || {});
  const kind = body.kind;
  if (kind !== "plan" && kind !== "parse") { res.status(400).json({ error: "kind는 plan 또는 parse" }); return; }

  try {
    let me = {};
    if (kind === "plan") { try { [me = {}] = await sql()`select p.duration_factor, p.focus_peak from profiles p join users u on u.id = p.user_id where u.username = ${user}`; } catch {} }
    const prompt = kind === "plan" ? planPrompt(body, me) : parsePrompt(body);
    let out = process.env.GROQ_API_KEY ? await groq(prompt) : { ok: false, status: 0, message: "" };
    if (!out.ok && process.env.GEMINI_API_KEY) out = await gemini(prompt);
    if (!out.ok) {
      const code = out.status === 429 ? "rate_limited"
        : (out.status === 400 && /api key/i.test(out.message)) || out.status === 401 || out.status === 403 ? "bad_key"
        : "api_error";
      res.status(code === "rate_limited" ? 429 : 502).json({ error: code });
      return;
    }
    if (out.blocked) { res.status(422).json({ error: "refused" }); return; }
    const data = extractJson(out.text);
    if (!data) { res.status(502).json({ error: "invalid_json" }); return; }
    res.status(200).json(data);
  } catch (e) {
    res.status(500).json({ error: "server_error" });
  }
}
