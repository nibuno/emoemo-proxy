interface RateLimiter {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

interface Env {
  AI: Ai;
  ALLOWED_ORIGINS: string;
  RATE_LIMITER: RateLimiter;
}

interface SuggestResult {
  colorIndex: number;
  fontIndex: number;
  reason: string;
}

const SYSTEM_PROMPT = `あなたは日本語のテキストから絵文字スタンプにふさわしい配色とフォントを選ぶアシスタントです。
与えられたテキストの意味・感情・雰囲気を読み取り、下記から最も合う文字色とフォントを 1 つずつ選んでください。

文字色（colorIndex）:
0=黒, 1=赤, 2=黄, 3=黄緑, 4=緑, 5=水色, 6=青, 7=紫, 8=ピンク, 9=オレンジ

フォント（fontIndex）:
0=ゴシック(標準), 1=丸ゴシック(柔らかい), 2=明朝体(格調高い), 3=モダン角ゴシック, 4=ポップ(賑やか), 5=手書き(ゆるい)

出力は必ず次の JSON 形式のみ。前後に説明文や \`\`\`json\`\`\` を付けないこと:
{"colorIndex": 0-9 の整数, "fontIndex": 0-5 の整数, "reason": "40字以内の日本語"}`;

const MAX_TEXT_LENGTH = 200;

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const i = Math.floor(value);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

function randomFallback(): SuggestResult {
  return {
    colorIndex: Math.floor(Math.random() * 10),
    fontIndex: Math.floor(Math.random() * 6),
    reason: "自動選択",
  };
}

function extractJson(raw: string): unknown {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

function normalizeResult(parsed: unknown): SuggestResult {
  if (!parsed || typeof parsed !== "object") return randomFallback();
  const obj = parsed as Record<string, unknown>;
  const colorRaw = typeof obj.colorIndex === "number" ? obj.colorIndex : Number(obj.colorIndex);
  const fontRaw = typeof obj.fontIndex === "number" ? obj.fontIndex : Number(obj.fontIndex);
  if (!Number.isFinite(colorRaw) || !Number.isFinite(fontRaw)) return randomFallback();
  const reason = typeof obj.reason === "string" ? obj.reason.slice(0, 80) : "自動選択";
  return {
    colorIndex: clampInt(colorRaw, 0, 9),
    fontIndex: clampInt(fontRaw, 0, 5),
    reason,
  };
}

function buildCorsHeaders(origin: string | null, allowed: string[]): HeadersInit {
  const allow = origin && allowed.includes(origin) ? origin : "";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function jsonResponse(body: unknown, status: number, cors: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...cors },
  });
}

async function runModel(env: Env, text: string): Promise<SuggestResult> {
  try {
    const result = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: text },
      ],
    });
    const raw: unknown = (result as { response?: unknown }).response;
    if (typeof raw !== "string") return randomFallback();
    const parsed = extractJson(raw);
    return normalizeResult(parsed);
  } catch (err) {
    console.error("AI.run failed", err);
    return randomFallback();
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const origin = req.headers.get("Origin");
    const allowed = env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
    const cors = buildCorsHeaders(origin, allowed);

    const url = new URL(req.url);

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname !== "/suggest") {
      return jsonResponse({ error: "Not Found" }, 404, cors);
    }

    if (req.method !== "POST") {
      return jsonResponse({ error: "Method Not Allowed" }, 405, cors);
    }

    if (!origin || !allowed.includes(origin)) {
      return jsonResponse({ error: "Forbidden" }, 403, cors);
    }

    // CF-Connecting-IP は Cloudflare エッジ経由なら必ず付与される。
    // 欠落は異常系なので全員共有バケット化せず 403 で弾く。
    const clientIp = req.headers.get("CF-Connecting-IP");
    if (!clientIp) {
      return jsonResponse({ error: "Forbidden" }, 403, cors);
    }

    // rate limiter が glitch した場合は fail-open（origin check が一次防御として残る）。
    try {
      const { success } = await env.RATE_LIMITER.limit({ key: clientIp });
      if (!success) {
        return jsonResponse({ error: "Too many requests" }, 429, cors);
      }
    } catch (err) {
      console.error("rate limiter failed", err);
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON" }, 400, cors);
    }

    const text = body && typeof body === "object" ? (body as Record<string, unknown>).text : undefined;
    if (typeof text !== "string" || text.length === 0 || text.length > MAX_TEXT_LENGTH) {
      return jsonResponse({ error: "text must be a string of 1..200 chars" }, 400, cors);
    }

    const result = await runModel(env, text);
    return jsonResponse(result, 200, cors);
  },
};
