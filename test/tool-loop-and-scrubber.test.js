import "./helpers/browser-stub.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  callOpenAICompatible,
  callOpenAICompatibleAudioAnalysis,
  extractOpenAICompatibleAnswer,
  findDroppableHistoryTurnIndex,
  normalizeContentToolCalls,
  normalizeOpenAIToolCalls,
  readOpenAICompatibleStream,
  rewriteToolMessagesAsPlainText
} from "../src/background/providers/openai-compatible.js";
import {
  isContextSizeError
} from "../src/background/providers/errors.js";
import {
  buildMediaLinkLegend,
  buildPromptAtLevel,
  collectContextProfiles,
  createStreamingIdScrubber,
  scrubInternalIds
} from "../src/background/prompt/build.js";
import {
  executeOpenAIToolCall,
  normalizeToolCacheArgs,
  parseToolArguments,
  parseToolArgumentsDetailed
} from "../src/background/tools/registry.js";
import {
  analyzeImageTool,
  formatInlineImageLabel
} from "../src/background/media/image.js";
import {
  analyzeVideoTool,
  hasSolidSubtitleCoverage,
  trimStitchedAnalysis
} from "../src/background/media/video.js";

function makeSseResponse(events) {
  const encoder = new TextEncoder();
  const lines = events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(lines));
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

function makeChunkedSseResponse(rawChunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of rawChunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

test("normalizeContentToolCalls ignores JSON code blocks inside prose and unknown tool names", () => {
  const proseWithPackageJson = [
    "Here is an example `package.json` for your project:",
    "",
    "```json",
    '{"name": "my-app", "version": "1.0.0"}',
    "```",
    "",
    "You can install dependencies with npm."
  ].join("\n");
  assert.deepEqual(normalizeContentToolCalls(proseWithPackageJson), []);

  const proseWithAlice = [
    "Sure, here is the user object:",
    "```json",
    '{"name": "Alice", "role": "admin"}',
    "```",
    "Let me know if you need anything else."
  ].join("\n");
  assert.deepEqual(normalizeContentToolCalls(proseWithAlice), []);

  // Even standalone JSON block with unknown tool name must be ignored
  const standaloneUnknown = '```json\n{"name": "my-app", "version": "1.0.0"}\n```';
  assert.deepEqual(normalizeContentToolCalls(standaloneUnknown), []);

  // Prose containing a valid tool name inside a fenced block must NOT be hijacked
  const proseWithToolExample = [
    "For example, the tool call JSON looks like:",
    "```json",
    '{"name": "get", "arguments": {"id": "p1"}}',
    "```",
    "This is just documentation."
  ].join("\n");
  assert.deepEqual(normalizeContentToolCalls(proseWithToolExample), []);

  // Allowed tool set filtering
  const unknownToOffer = '<tool_call>\n{"name": "web_search", "arguments": {"query": "test"}}\n</tool_call>';
  assert.deepEqual(normalizeContentToolCalls(unknownToOffer, new Set(["get"])), []);
  assert.equal(normalizeContentToolCalls(unknownToOffer, new Set(["get", "web_search"])).length, 1);
});

test("normalizeContentToolCalls strips <think> blocks and parses valid <tool_call> and standalone tool JSON", () => {
  const withThinkAndTag = [
    '<think>I should inspect {"name": "web_search", "arguments": {"query": "ignored"}}</think>',
    '<tool_call>{"name": "get", "arguments": {"id": "p1"}}</tool_call>'
  ].join("\n");
  const parsedTag = normalizeContentToolCalls(withThinkAndTag, new Set(["get"]));
  assert.equal(parsedTag.length, 1);
  assert.equal(parsedTag[0].function.name, "get");
  assert.equal(parsedTag[0].function.arguments, '{"id":"p1"}');

  const withThinkAndStandalone = [
    "<think>Need to search X.</think>",
    "```json",
    '{"name": "x_search", "arguments": {"query": "asklocal"}}',
    "```"
  ].join("\n");
  const parsedStandalone = normalizeContentToolCalls(withThinkAndStandalone, new Set(["x_search"]));
  assert.equal(parsedStandalone.length, 1);
  assert.equal(parsedStandalone[0].function.name, "x_search");

  const dataResult = normalizeOpenAIToolCalls({
    choices: [{
      message: {
        content: '```json\n{"name": "Alice"}\n```'
      }
    }]
  }, new Set(["get"]));
  assert.deepEqual(dataResult, []);
});

test("readOpenAICompatibleStream handles reasoning_content and <think> tags cleanly", async () => {
  const deltas = [];
  const progress = [];
  const res = makeChunkedSseResponse([
    'data: {"choices":[{"delta":{"reasoning_content":"step 1"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning":"step 2"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"nk>internal thought</thi"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"nk>\\n\\nFinal answer."}}]}\n\n',
    "data: [DONE]\n\n"
  ]);

  const data = await readOpenAICompatibleStream(
    res,
    { emitAnswerDelta: (chunk) => deltas.push(chunk) },
    (status) => progress.push(status)
  );

  assert.equal(deltas.join(""), "Final answer.");
  assert.equal(data.choices[0].message.content, "Final answer.");
  assert.ok(progress.includes("Model is thinking..."));
  assert.equal(extractOpenAICompatibleAnswer(data), "Final answer.");
});

test("readOpenAICompatibleStream falls back cleanly if stream ends inside unclosed <think>", async () => {
  const deltas = [];
  const res = makeSseResponse([
    { choices: [{ delta: { content: "<think>Partial unclosed reasoning" } }] },
    "[DONE]"
  ]);

  const data = await readOpenAICompatibleStream(
    res,
    { emitAnswerDelta: (chunk) => deltas.push(chunk) },
    () => {}
  );

  assert.equal(data.choices[0].message.content, "Partial unclosed reasoning");
  assert.equal(deltas.join(""), "Partial unclosed reasoning");
  assert.equal(extractOpenAICompatibleAnswer(data), "Partial unclosed reasoning");
});

test("extractOpenAICompatibleAnswer strips <think> blocks and falls back on unclosed <think>", () => {
  assert.equal(
    extractOpenAICompatibleAnswer({
      choices: [{ message: { content: "<think>Hidden</think>\n\nVisible answer" } }]
    }),
    "Visible answer"
  );
  assert.equal(
    extractOpenAICompatibleAnswer({
      choices: [{ message: { content: "<think>Only thought" } }]
    }),
    "Only thought"
  );
});

test("readOpenAICompatibleStream allocates separate slots for multi-tool deltas without fragment.index", async () => {
  const res = makeSseResponse([
    { choices: [{ delta: { tool_calls: [{ id: "call_a", function: { name: "get", arguments: '{"id":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ id: "call_a", function: { arguments: '"p1"}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ id: "call_b", function: { name: "web_search", arguments: '{"query":"hi"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    "[DONE]"
  ]);

  const data = await readOpenAICompatibleStream(res, {}, () => {});
  const calls = data.choices[0].message.tool_calls;
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, "call_a");
  assert.equal(calls[0].function.name, "get");
  assert.equal(calls[0].function.arguments, '{"id":"p1"}');
  assert.equal(calls[1].id, "call_b");
  assert.equal(calls[1].function.name, "web_search");
  assert.equal(calls[1].function.arguments, '{"query":"hi"}');
});

test("isContextSizeError matches OpenAI, Anthropic/OpenRouter, and llama.cpp errors", () => {
  assert.equal(
    isContextSizeError({ error: { type: "exceed_context_size_error", message: "exceeds the available context size" } }),
    true
  );
  assert.equal(
    isContextSizeError({ error: { code: "context_length_exceeded", message: "Too long" } }),
    true
  );
  assert.equal(
    isContextSizeError({ error: { message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 9500 tokens." } }),
    true
  );
  assert.equal(
    isContextSizeError({ error: { message: "This model's maximum context length is 8192 tokens, however you requested 9000 tokens." } }),
    true
  );
  assert.equal(
    isContextSizeError({ error: { message: "prompt is too long: 210000 tokens > 200000 maximum" } }),
    true
  );
  assert.equal(
    isContextSizeError({ error: { message: "input tokens exceed the limit" } }),
    true
  );
  assert.equal(
    isContextSizeError({ error: { message: "context length exceeded" } }),
    true
  );
  assert.equal(
    isContextSizeError({ error: { message: "Request exceeds the model limit" } }),
    true
  );
  assert.equal(
    isContextSizeError({ error: { message: "Token limit reached" } }),
    true
  );
  assert.equal(
    isContextSizeError({ error: { message: "Invalid API key" } }),
    false
  );
});

test("context overflow recovery protects anchor turn and mid-turn tool rejection rewrites prior tool messages", async () => {
  // Anchor turn protection check
  const messagesWithAnchor = [
    { role: "system", content: "sys" },
    { role: "user", content: "X post context:\n@alice: anchor post" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "follow-up question" },
    { role: "assistant", content: "a2" },
    { role: "user", content: "current question" }
  ];
  assert.equal(findDroppableHistoryTurnIndex(messagesWithAnchor, 4), 3);

  // Mid-turn tool rejection check
  const toolHistory = [
    { role: "system", content: "sys" },
    { role: "user", content: "question" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "fetch", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "Fetched 3 items." }
  ];
  rewriteToolMessagesAsPlainText(toolHistory);
  assert.equal(toolHistory.length, 4);
  assert.equal(toolHistory[2].role, "assistant");
  assert.equal("tool_calls" in toolHistory[2], false);
  assert.ok(toolHistory[2].content.length > 0);
  assert.equal(toolHistory[3].role, "user");
  assert.match(toolHistory[3].content, /^Tool results gathered so far:\nFetched 3 items\./);

  // Full callOpenAICompatible mid-turn tool rejection integration test
  const originalFetch = globalThis.fetch;
  const seenBodies = [];
  let callIndex = 0;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenBodies.push(body);
    callIndex += 1;
    if (callIndex === 1) {
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "fetch", arguments: "{}" } }]
          }
        }]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (callIndex === 2) {
      return new Response(JSON.stringify({
        error: { message: "This model does not support tool calls" }
      }), { status: 400, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: "Final answer without tools." } }]
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    const answer = await callOpenAICompatible(
      { endpoint: "https://example.com/v1", model: "test-model", maxToolTurns: 4 },
      "What happened?",
      {
        toolDiagnostics: { offered: [], calls: [], responseTurns: [], toolChoiceRejected: false, toolsRejected: false },
        toolResultCache: new Map()
      },
      () => {}
    );
    assert.equal(answer, "Final answer without tools.");
    assert.equal(seenBodies.length, 3);
    assert.equal("tools" in seenBodies[2], false);
    assert.equal(seenBodies[2].messages.some((m) => m.role === "tool" || m.tool_calls), false);
    assert.ok(seenBodies[2].messages.some((m) => m.role === "user" && m.content.startsWith("Tool results gathered so far:")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("callOpenAICompatibleAudioAnalysis does not send modalities: ['text', 'audio']", async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Audio summary: speech heard." } }]
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const text = await callOpenAICompatibleAudioAnalysis(
      { endpoint: "https://example.com/v1", model: "audio-model" },
      { prompt: "Transcribe", audioChunks: [{ base64: "AAAA", format: "wav", rangeLabel: "0:00-0:10" }] }
    );
    assert.equal(text, "Audio summary: speech heard.");
    assert.equal("modalities" in capturedBody, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scrubInternalIds preserves URLs, prose, code blocks, indentation, and markdown links while scrubbing leaks", () => {
  const map = new Map([
    ["p1", "@alice"],
    ["m1", "image from @alice"],
    ["l1", "Example Article"]
  ]);

  const input = [
    "Read https://example.com/m1-chip?p1=true for details on the 100 m2 apartment, L2 cache, and p53 gene.",
    "",
    "See [p1](https://x.com/alice/status/1) and `const ref = p1;`.",
    "",
    "```js",
    "const items = ['p1', 'm1', 'l1'];",
    "  console.log(items);",
    "```",
    "",
    "- Main item [p1] says hello.",
    "  - Nested bullet with (m1) and unmapped (m9).",
    "    - Deeper bullet referencing post p1 and image m1.",
    "",
    "Also @alice's post [p1] confirmed it [truncated: get p1 for full text] (lookup/analyze as p1)."
  ].join("\n");

  const scrubbed = scrubInternalIds(input, map);
  assert.ok(scrubbed.includes("https://example.com/m1-chip?p1=true"));
  assert.ok(scrubbed.includes("100 m2 apartment, L2 cache, and p53 gene."));
  assert.ok(scrubbed.includes("[p1](https://x.com/alice/status/1)"));
  assert.ok(scrubbed.includes("`const ref = p1;`"));
  assert.ok(scrubbed.includes("const items = ['p1', 'm1', 'l1'];\n  console.log(items);"));
  assert.ok(scrubbed.includes("- Main item @alice says hello."));
  assert.ok(scrubbed.includes("\n  - Nested bullet with image from @alice and unmapped (m9)."));
  assert.ok(scrubbed.includes("\n    - Deeper bullet referencing post @alice and image from @alice."));
  assert.ok(scrubbed.includes("Also @alice's post confirmed it the post is truncated."));
  assert.equal(scrubbed.includes("@alice's post @alice"), false);

  // When citationMap is null (e.g. history normalization), keep (m1) and indentation intact
  const nullMapInput = "  - Indented (m1) text and [p1] leak";
  assert.equal(scrubInternalIds(nullMapInput, null), "  - Indented (m1) text and leak");
});

test("createStreamingIdScrubber handles cross-chunk deduplication, markdown links, URLs, and code fences", () => {
  const map = new Map([["p1", "@alice"]]);
  const chunks = [
    "@alice's post ",
    "[p1]",
    " said check ",
    "[p1]",
    "(https://x.com/alice/status/1)",
    " and https://example.com/p1-page",
    " and ```\n[p1",
    "]\n``` end."
  ];
  const emitted = [];
  const scrubber = createStreamingIdScrubber((c) => emitted.push(c), map);
  for (const chunk of chunks) scrubber.push(chunk);
  scrubber.flush();
  const full = emitted.join("");
  assert.equal(
    full,
    "@alice's post said check [p1](https://x.com/alice/status/1) and https://example.com/p1-page and ```\n[p1]\n``` end."
  );
});

test("parseToolArgumentsDetailed and executeOpenAIToolCall reject malformed JSON", async () => {
  assert.deepEqual(parseToolArgumentsDetailed('{"id":"p1"}'), { ok: true, args: { id: "p1" }, error: "" });
  assert.deepEqual(parseToolArgumentsDetailed(""), { ok: true, args: {}, error: "" });
  assert.equal(parseToolArgumentsDetailed("{bad json").ok, false);
  assert.equal(parseToolArgumentsDetailed("[1, 2]").ok, false);
  assert.deepEqual(parseToolArguments('{"id":"p1"}'), { id: "p1" });
  assert.deepEqual(parseToolArguments("{bad json"), {});

  const result = await executeOpenAIToolCall(
    { id: "c1", function: { name: "web_search", arguments: "{bad json" } },
    { toolResultCache: new Map() },
    {}
  );
  assert.equal(result.ok, false);
  assert.equal(result.tool, "web_search");
  assert.match(result.error, /not valid JSON/i);

  // normalizeToolCacheArgs includes prompt for analyze_image and analyze_video
  const a = normalizeToolCacheArgs("analyze_image", { id: "m1", prompt: "read the sign" });
  const b = normalizeToolCacheArgs("analyze_image", { id: "m1", prompt: "describe the logo" });
  assert.notDeepEqual(a, b);
});

test("hasSolidSubtitleCoverage rejects untimed overlays and short-span captions on long videos", () => {
  // Untimed DOM overlay must never block audio transcription
  assert.equal(hasSolidSubtitleCoverage({
    durationMs: 15000,
    videoSubtitles: [{
      source: "Visible video subtitle overlay",
      cues: [
        { text: "This is a single long snapshot overlay caption line that should not block audio." },
        { text: "Second line of visible subtitle overlay text from the DOM." },
        { text: "Third line of visible subtitle overlay text from the DOM." },
        { text: "Fourth line of visible subtitle overlay text from the DOM." }
      ]
    }]
  }), false);

  // 5 seconds of timed captions on a 180-second video must return false
  assert.equal(hasSolidSubtitleCoverage({
    durationMs: 180000,
    videoSubtitles: [{
      source: "VTT",
      cues: [
        { start: "0:00", end: "0:01.2", text: "First caption segment at start." },
        { start: "0:01.2", end: "0:02.5", text: "Second caption segment at start." },
        { start: "0:02.5", end: "0:03.8", text: "Third caption segment at start." },
        { start: "0:03.8", end: "0:05.0", text: "Fourth caption segment at start." }
      ]
    }]
  }), false);

  // Timed captions spanning a 180s video should return true
  assert.equal(hasSolidSubtitleCoverage({
    durationMs: 180000,
    videoSubtitles: [{
      source: "VTT",
      cues: [
        { start: "0:00", end: "0:20", text: "Introductory speech covering the topic." },
        { start: "0:40", end: "1:00", text: "Middle section explaining the main argument." },
        { start: "1:15", end: "1:40", text: "Further explanation and concrete examples." },
        { start: "2:10", end: "2:50", text: "Closing remarks wrapping up the video." }
      ]
    }]
  }), true);
});

test("trimStitchedAnalysis trims === Audio window N of M === proportionally across all windows", () => {
  const w1 = "=== Audio window 1 of 3 (0:00-0:30) ===\n" + "A".repeat(400);
  const w2 = "=== Audio window 2 of 3 (0:30-1:00) ===\n" + "B".repeat(400);
  const w3 = "=== Audio window 3 of 3 (1:00-1:30) ===\n" + "C".repeat(400);
  const stitched = [w1, w2, w3].join("\n\n");

  const trimmed = trimStitchedAnalysis(stitched, 500);
  assert.ok(trimmed.includes("=== Audio window 1 of 3 (0:00-0:30) ==="));
  assert.ok(trimmed.includes("=== Audio window 2 of 3 (0:30-1:00) ==="));
  assert.ok(trimmed.includes("=== Audio window 3 of 3 (1:00-1:30) ==="));
  assert.ok(trimmed.includes("[trimmed for space]"));
  assert.ok(trimmed.length < stitched.length);
});

test("formatInlineImageLabel formats role and @handle cleanly without context id leaks", () => {
  const rootLabel = formatInlineImageLabel({
    target: { role: "root_post", authorHandle: "alice", contextId: "post:12345", altText: "Chart" }
  }, 0);
  assert.match(rootLabel, /^Image 1 \(on the thread root by @alice; alt text: "Chart"\)/);
  assert.equal(rootLabel.includes("Selected tweet image"), false);
  assert.equal(rootLabel.includes("post:12345"), false);

  const quotedLabel = formatInlineImageLabel({
    target: { role: "quoted_post", authorHandle: "@bob", contextId: "post:999" }
  }, 1);
  assert.match(quotedLabel, /^Image 2 \(on the quoted post by @bob\)/);

  const selectedLabel = formatInlineImageLabel({
    target: { role: "selected_post", authorHandle: "carol" }
  }, 0);
  assert.match(selectedLabel, /^Image 1 \(on the selected post by @carol\)/);
});

test("buildPromptAtLevel skips post presets when there is no post context", () => {
  const generalPrompt = buildPromptAtLevel("Explain quantum tunneling", {
    promptPreset: "explain"
  });
  assert.equal(generalPrompt.includes("Task (Explain):"), false);
  assert.equal(generalPrompt.includes("Explain what the selected post"), false);

  const postPrompt = buildPromptAtLevel("Explain this post.", {
    promptPreset: "explain",
    currentTweet: { statusId: "1", authorHandle: "alice", text: "Hello world" }
  });
  assert.ok(postPrompt.includes("Task (Explain):"));
});

test("buildMediaLinkLegend includes concise URL path without tracking params, and collectContextProfiles skips failed profiles", () => {
  const legend = buildMediaLinkLegend({
    currentTweet: {
      statusId: "1",
      authorHandle: "alice",
      text: "Check this",
      links: [{ url: "https://www.example.com/2026/11/article-slug/?utm_source=twitter&fbclid=123", title: "Article" }]
    }
  });
  assert.ok(legend.includes("(example.com/2026/11/article-slug)"));
  assert.equal(legend.includes("utm_source"), false);

  const profiles = collectContextProfiles({
    backgroundProfiles: {
      alice: { handle: "alice", error: "Timed out", bio: "", recentPosts: [] },
      bob: { handle: "bob", bio: "", recentPosts: [] }
    },
    cachedProfiles: {
      alice: { handle: "alice", bio: "Researcher", recentPosts: [] }
    }
  });
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].handle, "alice");
  assert.equal(profiles[0].bio, "Researcher");
});

test("analyzeImageTool and analyzeVideoTool do not short-circuit on generic analysis when a focused prompt is given", async () => {
  const imgTarget = {
    id: "m1",
    mediaType: "image",
    type: "image",
    url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    imageUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  };
  const imgContext = {
    currentTweet: { statusId: "1", authorHandle: "alice", text: "img", media: [imgTarget] },
    mediaAnalyses: [{ ok: true, type: "image", target: imgTarget, analysis: "Generic summary", focusPrompt: "" }]
  };
  const providerSettings = {
    allowImageAnalysis: true,
    allowVideoAnalysis: true,
    activeMainModelId: "vision-1",
    models: [{ id: "vision-1", provider: "openai-compatible", endpoint: "https://example.com/v1", model: "vision-model" }]
  };

  // Without focus prompt -> short-circuits
  const genericReuse = await analyzeImageTool({ id: "m1" }, imgContext, providerSettings);
  assert.equal(genericReuse.reusedFromContext, true);

  // With focus prompt when only generic exists -> runs focused analysis and records focusPrompt
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Summary: Plate reads ABC-123." } }]
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const focused = await analyzeImageTool({ id: "m1", prompt: "Read the small license plate" }, imgContext, providerSettings);
    assert.equal(fetchCalls, 1);
    assert.equal(focused.ok, true);
    assert.equal(focused.reusedFromContext, undefined);
    assert.equal(focused.focusPrompt, "Read the small license plate");

    // Repeated identical focused call now dedupes via context.mediaAnalyses
    const focusedReuse = await analyzeImageTool({ id: "m1", prompt: "Read the small license plate" }, imgContext, providerSettings);
    assert.equal(fetchCalls, 1);
    assert.equal(focusedReuse.reusedFromContext, true);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const vidTarget = {
    id: "m2",
    mediaType: "video",
    type: "video",
    url: "https://video.twimg.com/amplify_video/777/vid/a.mp4",
    srcUrl: "https://video.twimg.com/amplify_video/777/vid/a.mp4",
    mediaId: "777"
  };
  const vidContext = {
    currentTweet: { statusId: "2", authorHandle: "bob", text: "vid", media: [vidTarget] },
    mediaAnalyses: [{ ok: true, type: "video", target: vidTarget, analysis: "Generic video summary", focusPrompt: "" }],
    abortSignal: AbortSignal.abort()
  };
  const vidGenericReuse = await analyzeVideoTool({ id: "m2" }, vidContext, { allowVideoAnalysis: true });
  assert.equal(vidGenericReuse.reusedFromContext, true);

  // With a distinct focus prompt, analyzeVideoTool bypasses the generic analysis and calls analyzeMediaShared
  await assert.rejects(
    () => analyzeVideoTool({ id: "m2", prompt: "Count the red cars" }, vidContext, { allowVideoAnalysis: true }),
    { name: "AbortError" }
  );

  // Matching focusPrompt on video -> short-circuits
  vidContext.mediaAnalyses.push({ ok: true, type: "video", target: vidTarget, analysis: "Two red cars.", focusPrompt: "Count the red cars" });
  const vidFocusedReuse = await analyzeVideoTool({ id: "m2", prompt: "Count the red cars" }, vidContext, { allowVideoAnalysis: true });
  assert.equal(vidFocusedReuse.reusedFromContext, true);
});

test("normalizeToolCacheArgs distinguishes x_search sort modes and buildPromptAtLevel renders auto-read page date/author", () => {
  const topArgs = normalizeToolCacheArgs("x_search", { query: "tariffs", sort: "top" });
  const latestArgs = normalizeToolCacheArgs("x_search", { query: "tariffs", sort: "latest" });
  assert.notDeepEqual(topArgs, latestArgs);

  const prompt = buildPromptAtLevel("Explain", {
    currentTweet: { statusId: "1", authorHandle: "alice", text: "See article" },
    webReads: [{
      ok: true,
      target: { url: "https://example.com/news/2026/story" },
      page: {
        url: "https://example.com/news/2026/story",
        title: "Major Update",
        siteName: "Example News",
        publishedAt: "2026-11-20",
        author: "Jane Doe",
        text: "Article body."
      }
    }]
  });
  assert.ok(prompt.includes("published 2026-11-20"));
  assert.ok(prompt.includes("by Jane Doe"));
});
