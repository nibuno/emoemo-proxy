interface RateLimiter {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

interface Env {
  AI: Ai;
  EVENTS: AnalyticsEngineDataset;
  ALLOWED_ORIGINS: string;
  RATE_LIMITER: RateLimiter;
}

interface SuggestResult {
  colorIndex: number;
  fontIndex: number;
  reason: string;
  fallback: boolean;
}

const SYSTEM_PROMPT = `あなたは日本語のテキストから絵文字スタンプにふさわしい配色とフォントを選ぶアシスタントです。
与えられたテキストの意味・感情・雰囲気を読み取り、下記から最も合う文字色とフォントを 1 つずつ選んでください。

文字色（colorIndex）:
0=黒, 1=赤, 2=山吹(濃い黄), 3=黄緑, 4=緑, 5=水色, 6=青, 7=紫, 8=ピンク, 9=オレンジ

フォント（fontIndex）:
0=ゴシック(標準), 1=丸ゴシック(柔らかい), 2=明朝体(格調高い), 3=モダン角ゴシック, 4=ポップ(賑やか), 5=手書き(ゆるい)

出力は必ず次の JSON 形式のみ。前後に説明文や \`\`\`json\`\`\` を付けないこと:
{"colorIndex": 0-9 の整数, "fontIndex": 0-5 の整数, "reason": "40字以内の日本語"}`;

const MAX_TEXT_LENGTH = 200;

const COLOR_COUNT = 10;
const FONT_COUNT = 6;
const FALLBACK_REASON = "AI判定に失敗！代わりにemoemoがいい感じにしてみました";

const SUGGEST_RESULT_SCHEMA = {
  type: "object",
  properties: {
    colorIndex: { type: "integer", minimum: 0, maximum: COLOR_COUNT - 1 },
    fontIndex: { type: "integer", minimum: 0, maximum: FONT_COUNT - 1 },
    reason: { type: "string", minLength: 1, maxLength: 40 },
  },
  required: ["colorIndex", "fontIndex", "reason"],
  additionalProperties: false,
} as const;

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

type InvalidEventReason = "json" | "size" | "schema";

async function readEvent(req: Request): Promise<AnalyticsEngineDataPoint | InvalidEventReason> {
  const reader = req.body?.getReader();
  if (!reader) return "json";
  const buffer = new Uint8Array(512);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.byteLength > buffer.length) {
      await reader.cancel();
      return "size";
    }
    buffer.set(value, length);
    length += value.byteLength;
  }
  const json = new TextDecoder().decode(buffer.subarray(0, length));
  return eventDataPoint(JSON.parse(json)) ?? "schema";
}

// /event accepts only the fields defined for that operation. No request strings
// other than the enumerated operation and background can reach Analytics Engine.
function eventDataPoint(body: unknown): AnalyticsEngineDataPoint | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const event = body as Record<string, unknown>;
  const { name, background, color_index, font_index, frame_count, frame_delay } = event;
  const fields = Object.keys(event).length;
  const validBackground = background === "white" || background === "dark" || background === "transparent";
  const validColor = isIntInRange(color_index, 0, COLOR_COUNT - 1);
  const validFont = isIntInRange(font_index, 0, FONT_COUNT - 1);

  // Checking the required values and total field count also rejects extra keys.
  // Zeroes in unused double slots keep the remaining columns at fixed positions.
  switch (name) {
    case "page_open":
      if (fields === 1) return { indexes: [name], blobs: [name] };
      break;
    case "download_png":
      if (fields === 4 && validBackground && validColor && validFont) {
        return { indexes: [name], blobs: [name, background], doubles: [color_index, font_index] };
      }
      break;
    case "download_gif":
      if (fields === 4 && validBackground && isIntInRange(frame_count, 2, 6) &&
          (frame_delay === 450 || frame_delay === 1000 || frame_delay === 1500)) {
        return { indexes: [name], blobs: [name, background], doubles: [0, 0, frame_count, frame_delay] };
      }
      break;
    case "auto_style_used":
      if (fields === 3 && validColor && validFont) {
        return { indexes: [name], blobs: [name], doubles: [color_index, font_index] };
      }
      break;
    case "font_changed":
      if (fields === 2 && validFont) return { indexes: [name], blobs: [name], doubles: [0, font_index] };
      break;
  }
  return null;
}

function randomFallback(): SuggestResult {
  return {
    colorIndex: Math.floor(Math.random() * COLOR_COUNT),
    fontIndex: Math.floor(Math.random() * FONT_COUNT),
    reason: FALLBACK_REASON,
    fallback: true,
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

type InvalidModelOutput = "not_object" | "out_of_range" | "no_reason";
type FallbackReason = InvalidModelOutput | "ai_error";

function normalizeResult(parsed: unknown): SuggestResult | InvalidModelOutput {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "not_object";
  }
  const obj = parsed as Record<string, unknown>;
  if (
    !isIntInRange(obj.colorIndex, 0, COLOR_COUNT - 1) ||
    !isIntInRange(obj.fontIndex, 0, FONT_COUNT - 1)
  ) {
    return "out_of_range";
  }
  if (typeof obj.reason !== "string" || !obj.reason.trim()) {
    return "no_reason";
  }
  return {
    colorIndex: obj.colorIndex,
    fontIndex: obj.fontIndex,
    reason: obj.reason.trim().slice(0, 40),
    fallback: false,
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
  let reason: FallbackReason;
  try {
    const result = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: text },
      ],
      response_format: {
        type: "json_schema",
        json_schema: SUGGEST_RESULT_SCHEMA,
      },
    });
    const raw: unknown = (result as { response?: unknown } | null)?.response;
    const parsed = typeof raw === "string" ? extractJson(raw) : raw;
    const suggestion = normalizeResult(parsed);
    if (typeof suggestion !== "string") return suggestion;
    reason = suggestion;
  } catch {
    reason = "ai_error";
  }

  try {
    env.EVENTS.writeDataPoint({ indexes: ["ai_fallback"], blobs: ["ai_fallback", reason] });
  } catch {
    // Keep serving a suggestion even if the metrics binding fails.
    console.warn("Could not record ai_fallback");
  }
  return randomFallback();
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

    const isEvent = url.pathname === "/event";
    if (!isEvent && url.pathname !== "/suggest") {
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
      // Keep event traffic out of the AI suggestion quota.
      const key = isEvent ? `event:${clientIp}` : clientIp;
      const { success } = await env.RATE_LIMITER.limit({ key });
      if (!success) {
        return jsonResponse({ error: "Too many requests" }, 429, cors);
      }
    } catch {
      console.error("rate limiter failed");
    }

    if (isEvent) {
      const point = await readEvent(req).catch(() => "json" as const);
      if (typeof point === "string") {
        env.EVENTS.writeDataPoint({ indexes: ["invalid_event"], blobs: ["invalid_event", point] });
        return jsonResponse({ error: point === "json" ? "Invalid JSON" : "Invalid event" }, 400, cors);
      }
      env.EVENTS.writeDataPoint(point);
      return new Response(null, { status: 204, headers: cors });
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
