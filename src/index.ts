import { rollup, type RollupEnv } from "./rollup.ts";

interface RateLimiter {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

interface Env extends RollupEnv {
  AI: Ai;
  EVENTS: AnalyticsEngineDataset;
  ALLOWED_ORIGINS: string;
  RATE_LIMITER: RateLimiter;
}

interface SuggestResult {
  colorIndex: number;
  fontIndex: number;
  reason: string;
  motion?: keyof typeof MOTIONS;
  fallback: boolean;
}

const SYSTEM_PROMPT = `あなたは日本語のテキストから絵文字スタンプにふさわしい配色とフォントを選ぶアシスタントです。
与えられたテキストの意味・感情・雰囲気を読み取り、下記から最も合う文字色とフォントを 1 つずつ選んでください。

文字色（colorIndex）:
0=黒, 1=赤, 2=山吹(濃い黄), 3=黄緑, 4=緑, 5=水色, 6=青, 7=紫, 8=ピンク, 9=オレンジ

フォント（fontIndex）:
0=ゴシック(標準), 1=丸ゴシック(柔らかい), 2=明朝体(格調高い), 3=モダン角ゴシック, 4=ポップ(賑やか), 5=手書き(ゆるい)

`;
const STYLE_OUTPUT = `出力は必ず次の JSON 形式のみ。前後に説明文や \`\`\`json\`\`\` を付けないこと:
{"colorIndex": 0-9 の整数, "fontIndex": 0-5 の整数, "reason": "40字以内の日本語"}`;

// emoemo の src/utils/textMotions.ts にあるプリセットのキーと対応する。
const MOTIONS = {
  bounce: "ぴょんぴょん（喜び、弾む期待）",
  shake: "ふるふる（否定、戸惑い、震え）",
  bow: "ぺこり（感謝、お願い、お詫び）",
  peek: "ちらっ（好奇心、そっと様子を見る）",
  impact: "どん！（強調、宣言、達成）",
  spin: "くるん（遊び心、華やかな称賛）",
  glide: "すーっ（退場、移動、お先に）",
  sleep: "すやすや（眠気、休息）",
} as const;
const MOTION_OUTPUT = `動く文字のスタンプです。言葉の意味やニュアンスに最も合う動きを1つ選び、motion にそのキーを返してください。
${Object.entries(MOTIONS).map(([key, meaning]) => `${key}=${meaning}`).join("、")}
出力は指定された JSON のみ。reason は40字以内の日本語で、動きが言葉に合う理由も含めてください。`;

const MAX_TEXT_LENGTH = 200;

const COLOR_COUNT = 10;
const FONT_COUNT = 6;
// JSON Schema の maxLength に達すると、モデルの出力は文の途中で打ち切られる。
// プロンプトで頼む40字は守られないことがあるので、上限には余裕を持たせる。
const MAX_REASON_LENGTH = 100;
const FALLBACK_REASON = "AI判定に失敗！代わりにemoemoがいい感じにしてみました";

const SUGGEST_RESULT_SCHEMA = {
  type: "object",
  properties: {
    colorIndex: { type: "integer", minimum: 0, maximum: COLOR_COUNT - 1 },
    fontIndex: { type: "integer", minimum: 0, maximum: FONT_COUNT - 1 },
    reason: { type: "string", minLength: 1, maxLength: MAX_REASON_LENGTH },
  },
  required: ["colorIndex", "fontIndex", "reason"],
  additionalProperties: false,
} as const;

const MOTION_RESULT_SCHEMA = {
  ...SUGGEST_RESULT_SCHEMA,
  properties: {
    ...SUGGEST_RESULT_SCHEMA.properties,
    motion: { type: "string", enum: Object.keys(MOTIONS) },
  },
  required: [...SUGGEST_RESULT_SCHEMA.required, "motion"],
} as const;

function isMotion(value: unknown): value is keyof typeof MOTIONS {
  return typeof value === "string" && Object.hasOwn(MOTIONS, value);
}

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
    case "motion_open":
    case "page_open":
      if (fields === 1) return { indexes: [name], blobs: [name] };
      break;
    case "download_png":
      if (fields === 4 && validBackground && validColor && validFont) {
        return { indexes: [name], blobs: [name, background], doubles: [color_index, font_index] };
      }
      break;
    case "download_motion_gif":
      if (fields === 3 && validBackground && isMotion(event.motion)) {
        return { indexes: [name], blobs: [name, background, event.motion] };
      }
      break;
    case "download_gif":
      if (fields === 4 && validBackground && isIntInRange(frame_count, 2, 6) &&
          (frame_delay === 450 || frame_delay === 1000 || frame_delay === 1500)) {
        return { indexes: [name], blobs: [name, background], doubles: [0, 0, frame_count, frame_delay] };
      }
      break;
    case "auto_style_used":
      if (validColor && validFont) {
        const doubles = [color_index, font_index];
        if (fields === 3) return { indexes: [name], blobs: [name], doubles };
        if (fields === 4 && event.motion_applied === true) {
          return { indexes: [name], blobs: [name, "motion"], doubles };
        }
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

type InvalidModelOutput = "not_object" | "out_of_range" | "no_reason" | "invalid_motion";
type FallbackReason = InvalidModelOutput | "ai_error";

// 上限に達した理由文は途中で切れているとみなし、「…」で終える。
function trimReason(reason: string): string {
  // 絵文字を途中で分断しないよう、コードポイント単位で数える。
  const chars = Array.from(reason);
  if (chars.length < MAX_REASON_LENGTH) return reason.trim();
  return `${chars.slice(0, MAX_REASON_LENGTH - 1).join("").trim()}…`;
}

function normalizeResult(parsed: unknown, includeMotion: boolean): SuggestResult | InvalidModelOutput {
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
  const result: SuggestResult = {
    colorIndex: obj.colorIndex,
    fontIndex: obj.fontIndex,
    reason: trimReason(obj.reason),
    fallback: false,
  };
  if (includeMotion) {
    if (!isMotion(obj.motion)) return "invalid_motion";
    result.motion = obj.motion;
  }
  return result;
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

async function runModel(env: Env, text: string, includeMotion: boolean): Promise<SuggestResult> {
  let reason: FallbackReason;
  try {
    const result = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
      messages: [
        { role: "system", content: SYSTEM_PROMPT + (includeMotion ? MOTION_OUTPUT : STYLE_OUTPUT) },
        { role: "user", content: text },
      ],
      response_format: {
        type: "json_schema",
        json_schema: includeMotion ? MOTION_RESULT_SCHEMA : SUGGEST_RESULT_SCHEMA,
      },
    });
    const raw: unknown = (result as { response?: unknown } | null)?.response;
    const parsed = typeof raw === "string" ? extractJson(raw) : raw;
    const suggestion = normalizeResult(parsed, includeMotion);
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
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await rollup(env, controller.scheduledTime);
  },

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

    const input = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const text = input.text;
    if (typeof text !== "string" || text.length === 0 || text.length > MAX_TEXT_LENGTH) {
      return jsonResponse({ error: "text must be a string of 1..200 chars" }, 400, cors);
    }

    const result = await runModel(env, text, input.includeMotion === true);
    return jsonResponse(result, 200, cors);
  },
};
