import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.ts";

const origin = "https://nibuno.github.io";
const ip = "192.0.2.1";

function fixture(success = true) {
  const points = [];
  const keys = [];
  const env = {
    ALLOWED_ORIGINS: origin,
    EVENTS: { writeDataPoint: (point) => points.push(point) },
    RATE_LIMITER: { limit: async ({ key }) => { keys.push(key); return { success }; } },
    AI: { run: async () => ({ response: { colorIndex: 1, fontIndex: 0, reason: "test" } }) },
  };
  const sendRaw = (body, path = "/event", headers = {}) => worker.fetch(new Request("https://example.test" + path, {
    method: "POST", body, headers: { Origin: origin, "CF-Connecting-IP": ip, ...headers },
  }), env);
  const send = (data, path, headers) => sendRaw(JSON.stringify(data), path, headers);
  return { env, points, keys, send, sendRaw };
}

test("each event writes only its fixed Analytics Engine columns", async () => {
  const { points, send } = fixture();
  const cases = [
    ["page_open", {}, [], undefined],
    ["motion_open", {}, [], undefined],
    ["download_motion_gif", { background: "white", motion: "bow" }, ["white", "bow"], undefined],
    ["auto_style_used", { color_index: 0, font_index: 5, motion_applied: true }, ["motion"], [0, 5]],
    ["download_png", { background: "dark", color_index: 9, font_index: 0 }, ["dark"], [9, 0]],
    ["download_gif", { background: "transparent", frame_count: 6, frame_delay: 450 }, ["transparent"], [0, 0, 6, 450]],
    ["auto_style_used", { color_index: 0, font_index: 5 }, [], [0, 5]],
    ["font_changed", { font_index: 3 }, [], [0, 3]],
  ];
  for (const [name, params, blobs, doubles] of cases) {
    const response = await send({ name, ...params });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
    assert.deepEqual(points.shift(), { indexes: [name], blobs: [name, ...blobs], ...(doubles && { doubles }) });
  }
});

test("unknown names, fields, text, and unsupported values never reach the dataset", async () => {
  const { points, send } = fixture();
  for (const body of [
    { name: "motion_open", text: "private" },
    { name: "download_motion_gif", background: "white", motion: "constructor" },
    { name: "download_motion_gif", background: "white", motion: "bow", text: "private" },
    { name: "auto_style_used", color_index: 0, font_index: 0, motion_applied: "private" },
    null, [], { name: "unlisted" }, { name: "page_open", text: "sample text" },
    { name: "download_png", background: "sample text", color_index: 1, font_index: 2 },
    { name: "download_png", background: "white", color_index: 10, font_index: 0 },
    { name: "font_changed", font_index: "1" }, { name: "font_changed", font_index: 1.5 },
    { name: "auto_style_used", font_index: 0 },
    { name: "download_gif", background: "white", frame_count: 1, frame_delay: 450 },
    { name: "download_gif", background: "dark", frame_count: 2, frame_delay: 451 },
    { name: "invalid_event", reason: "custom reason" },
    { name: "ai_fallback", reason: "ai_error" },
  ]) {
    assert.equal((await send(body)).status, 400);
    assert.deepEqual(points.splice(0), [{ indexes: ["invalid_event"], blobs: ["invalid_event", "schema"] }]);
  }
});

test("malformed and oversized bodies record only the fixed reason", async () => {
  const { points, sendRaw } = fixture();
  const valid = JSON.stringify({ name: "page_open" }).padEnd(512);
  assert.equal((await sendRaw(valid)).status, 204);
  assert.deepEqual(points.pop(), { indexes: ["page_open"], blobs: ["page_open"] });
  for (const [body, reason] of [[valid + " ", "size"], ["{private", "json"], ["", "json"]]) {
    assert.equal((await sendRaw(body)).status, 400);
    assert.deepEqual(points.splice(0), [{ indexes: ["invalid_event"], blobs: ["invalid_event", reason] }]);
  }
  assert.equal((await sendRaw("{", "/suggest")).status, 400);
  assert.deepEqual(points, []);
});

test("origin and rate limits apply to events, independently of suggestions", async () => {
  const { points, keys, send } = fixture();
  const event = { name: "page_open" };
  assert.equal((await send(event, "/event", { Origin: "https://example.test" })).status, 403);
  assert.equal((await send(event, "/event", { "CF-Connecting-IP": "" })).status, 403);
  assert.deepEqual(keys, []);
  await send(event);
  assert.equal((await send({ text: "test" }, "/suggest")).status, 200);
  assert.equal(points.length, 1);
  assert.deepEqual(keys, ["event:" + ip, ip]);

  const limited = fixture(false);
  assert.equal((await limited.send(event)).status, 429);
  assert.deepEqual(limited.points, []);
});

test("suggest records exactly one fixed reason for each fallback", async () => {
  const { env, points, send } = fixture();
  const text = "入力に由来する文字列";
  const cases = [
    ["not_object", () => ({ response: text })],
    ["not_object", () => ({ response: [] })],
    ["out_of_range", () => ({ response: { colorIndex: text, fontIndex: { text }, reason: text } })],
    ["out_of_range", () => ({ response: { colorIndex: 0, fontIndex: 6, reason: text } })],
    ["no_reason", () => ({ response: { colorIndex: 1, fontIndex: 0, reason: " " } })],
    ["ai_error", () => { throw new Error(text); }],
  ];
  for (const [reason, run] of cases) {
    env.AI.run = run;
    const response = await send({ text }, "/suggest", { "Sec-GPC": "1", DNT: "1" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).fallback, true);
    assert.deepEqual(points.splice(0), [{ indexes: ["ai_fallback"], blobs: ["ai_fallback", reason] }]);
  }
});

test("a valid suggestion skips metrics and a metrics failure still returns a fallback", async () => {
  const { env, points, send } = fixture();
  const response = await send({ text: "test" }, "/suggest");
  assert.deepEqual(await response.json(), { colorIndex: 1, fontIndex: 0, reason: "test", fallback: false });
  assert.deepEqual(points, []);

  env.AI.run = async () => ({ response: null });
  env.EVENTS.writeDataPoint = () => { throw new Error("unavailable"); };
  const fallback = await send({ text: "test" }, "/suggest");
  assert.equal(fallback.status, 200);
  assert.equal((await fallback.json()).fallback, true);
});

test("motion suggestions use the input text and the eight supported effects in one AI call", async () => {
  const { env, send } = fixture();
  let calls = 0;
  env.AI.run = async (_, input) => {
    calls++;
    assert.equal(input.messages[1].content, "ありがとうございます");
    const schema = input.response_format.json_schema;
    assert.ok(schema.required.includes("motion"));
    assert.deepEqual(schema.properties.motion.enum, ["bounce", "shake", "bow", "peek", "impact", "spin", "glide", "sleep"]);
    return { response: { colorIndex: 4, fontIndex: 1, motion: "bow", reason: "感謝のおじぎ" } };
  };
  const response = await send({ text: "ありがとうございます", includeMotion: true }, "/suggest");
  assert.equal(calls, 1);
  assert.deepEqual(await response.json(), { colorIndex: 4, fontIndex: 1, motion: "bow", reason: "感謝のおじぎ", fallback: false });
});

test("ordinary suggestions omit motion, and invalid motion output uses the existing fallback", async () => {
  const { env, send } = fixture();
  env.AI.run = async (_, input) => {
    const schema = input.response_format.json_schema;
    return { response: { colorIndex: 0, fontIndex: 0, reason: "test", motion: schema.required.includes("motion") ? "unknown" : "bow" } };
  };
  const plain = await send({ text: "感謝" }, "/suggest");
  assert.deepEqual(await plain.json(), { colorIndex: 0, fontIndex: 0, reason: "test", fallback: false });
  const fallback = await (await send({ text: "感謝", includeMotion: true }, "/suggest")).json();
  assert.equal(fallback.fallback, true);
  assert.equal("motion" in fallback, false);
});

test("suggest keeps a reason over 40 characters and marks one that hits the limit", async () => {
  const { env, send } = fixture();
  const sentence = "失敗のテキストには否定的な感情が強く出ているため、赤色と標準のゴシックフォントが適しています。";
  let maxLength;
  for (const [reason, expected] of [
    [sentence, sentence],
    ["あ".repeat(99), "あ".repeat(99)],
    ["あ".repeat(100), "あ".repeat(99) + "…"],
    ["あ".repeat(150), "あ".repeat(99) + "…"],
    ["あ".repeat(98) + "😀", "あ".repeat(98) + "😀"],
    ["あ".repeat(98) + "😀の", "あ".repeat(98) + "😀…"],
    [" " + "あ".repeat(99), "あ".repeat(98) + "…"],
  ]) {
    env.AI.run = async (_model, options) => {
      maxLength = options.response_format.json_schema.properties.reason.maxLength;
      return { response: { colorIndex: 1, fontIndex: 0, reason } };
    };
    const response = await send({ text: "失敗" }, "/suggest");
    assert.equal((await response.json()).reason, expected);
    // モデル側の上限が短いと、ここに届く前に文が切れる。
    assert.equal(maxLength, 100);
  }
});
