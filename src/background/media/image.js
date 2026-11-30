import { api } from "../api.js";
import {
  DONT_RETRY_HINT,
  MAX_MEDIA_DATA_URL_BYTES,
  MAX_MEDIA_IMAGE_BYTES,
  MEDIA_ANALYSIS_CHUNK_HEARTBEAT_MS,
  MEDIA_IMAGE_CACHE_LIMIT
} from "../constants.js";
import {
  isAllowedHttpUrl
} from "../../lib/url.js";
import {
  arrayBufferToBase64,
  cloneJson,
  formatSeconds,
  runWithProgressHeartbeat
} from "../../lib/utils.js";
import {
  MEDIA_IMAGE_CACHE,
  buildImageDataCacheKey,
  buildMediaAnalysisCacheKey,
  findExistingMediaAnalysis,
  mediaTargetsMatch,
  readCachedMediaAnalysis,
  rememberLimitedCache,
  writeCachedMediaAnalysis
} from "../media/cache.js";
import {
  callOpenAICompatibleAudioAnalysis,
  callOpenAICompatibleMediaAnalysis
} from "../providers/openai-compatible.js";
import {
  getMediaModel
} from "../settings.js";
import {
  withLane
} from "../orchestrator/tasks.js";
import {
  analyzeMediaShared
} from "./jobs.js";
import {
  buildInspectableItems,
  compactMediaRef,
  resolveInspectableMediaTarget,
  summarizeMediaTarget
} from "../tools/inspectables.js";

export async function analyzeImageTool(args, context, settings) {
  if (!settings.allowImageAnalysis) {
    return { ok: false, tool: "analyze_image", error: "Image analysis is disabled in AskLocal settings." };
  }

  const target = resolveInspectableMediaTarget(args, context, "image");
  if (!target) {
    const available = buildInspectableItems(context);
    return {
      ok: false,
      tool: "analyze_image",
      error: `Could not resolve the requested image. ${DONT_RETRY_HINT}`,
      availableImages: available.media.filter((item) => item.mediaType === "image").slice(0, 12).map(compactMediaRef)
    };
  }

  const requestedFocus = String(args?.prompt || "").replace(/\s+/g, " ").trim();
  const existing = requestedFocus
    ? (() => {
      const match = (context.mediaAnalyses ?? []).find((analysis) => {
        return analysis?.ok
          && analysis.type === "image"
          && mediaTargetsMatch(analysis.target, target)
          && String(analysis.focusPrompt || "").replace(/\s+/g, " ").trim() === requestedFocus;
      });
      return match ? { ...cloneJson(match), cached: true, reusedFromContext: true } : null;
    })()
    : findExistingMediaAnalysis(context, target, "image");
  if (existing) {
    // The full analysis is already in the prompt or an earlier tool result;
    // returning it again would only duplicate those tokens.
    return {
      ok: true,
      tool: "analyze_image",
      type: "image",
      cached: true,
      reusedFromContext: true,
      target: existing.target,
      summary: String(existing.analysis || "").replace(/\s+/g, " ").trim().slice(0, 280)
    };
  }

  return analyzeMediaShared(target, args, context, settings);
}
/**
 * Analyze one resolved image. Does not touch context.mediaAnalyses: callers (the shared
 * media job) add the result to every ask waiting for it.
 */
export async function analyzeImageTarget(target, args, context, settings) {
  const providerSettings = resolveMediaProviderSettings(settings, "image");
  const cacheKey = buildMediaAnalysisCacheKey("image", target, context, args, providerSettings);
  const cached = await readCachedMediaAnalysis(cacheKey, target, context);
  if (cached) return cached;

  const image = await loadImageForAnalysis(target, context);
  if (!image.ok) {
    return {
      ok: false,
      tool: "analyze_image",
      type: "image",
      target: summarizeMediaTarget(target),
      error: image.error
    };
  }

  const prompt = buildImageAnalysisPrompt(args.prompt, target, context, {
    includeQuestion: !args.automatic,
    automatic: Boolean(args.automatic)
  });
  await context.reportProgress?.("Analyzing image...");
  const analysisText = await runWithProgressHeartbeat(
    () => withLane("vision", () => callMediaAnalysisProvider(providerSettings, {
      kind: "image",
      prompt,
      images: [image],
      target,
      signal: context.abortSignal
    }), context.abortSignal),
    {
      reportProgress: context.reportProgress,
      label: (seconds) => (seconds ? `Still analyzing image — ${seconds}s...` : "Still analyzing image..."),
      heartbeatMs: MEDIA_ANALYSIS_CHUNK_HEARTBEAT_MS,
      signal: context.abortSignal
    }
  );

  const result = {
    ok: true,
    tool: "analyze_image",
    type: "image",
    target: summarizeMediaTarget(target),
    model: `${providerSettings.provider}:${providerSettings.model}`,
    focusPrompt: String(args?.prompt || "").trim(),
    analysis: analysisText
  };
  await writeCachedMediaAnalysis(cacheKey, result, context, target);
  return result;
}
export async function loadImageForAnalysis(target, context) {
  const url = target.imageUrl || target.url || target.posterUrl;
  if (!url) return { ok: false, error: "The image did not have a readable URL." };
  const mediaSessionId = String(context?.mediaSessionId || "").trim();
  const cacheKey = buildImageDataCacheKey(target);
  const cached = MEDIA_IMAGE_CACHE.get(cacheKey);
  if (cached) {
    rememberLimitedCache(MEDIA_IMAGE_CACHE, cacheKey, cached, MEDIA_IMAGE_CACHE_LIMIT, cached.sessionId || mediaSessionId);
    const { sessionId, ...value } = cached;
    return { ...value, cached: true };
  }

  const loaded = await fetchMediaImageAsDataUrl(url, {
    label: target.altText || target.label || "image",
    sourceUrl: target.url || url
  });
  if (loaded.ok) {
    rememberLimitedCache(MEDIA_IMAGE_CACHE, cacheKey, { ...loaded, cached: false, sessionId: mediaSessionId }, MEDIA_IMAGE_CACHE_LIMIT, mediaSessionId);
  }
  return loaded;
}
export async function fetchMediaImageAsDataUrl(url, meta = {}) {
  const raw = String(url || "").trim();
  if (!raw) return { ok: false, error: "Image URL was empty." };

  if (raw.startsWith("data:image/")) {
    if (raw.length > MAX_MEDIA_DATA_URL_BYTES) {
      return { ok: false, error: "In-memory image capture was too large." };
    }
    return {
      ok: true,
      dataUrl: raw,
      mimeType: extractDataUrlMimeType(raw) || "image/jpeg",
      label: meta.label || "image",
      sourceUrl: meta.sourceUrl || ""
    };
  }

  if (!isAllowedHttpUrl(raw)) {
    return { ok: false, error: "Only http(s) and data:image URLs can be analyzed." };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(raw, {
      headers: { Accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.9,*/*;q=0.3" },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Image request failed: ${response.status}`);

    const contentLength = Number(response.headers.get("content-length") || 0);
    if (contentLength > MAX_MEDIA_IMAGE_BYTES) throw new Error("Image was too large to analyze.");

    const contentType = (response.headers.get("content-type") || "image/jpeg").split(";")[0].trim() || "image/jpeg";
    if (!contentType.toLowerCase().startsWith("image/")) {
      throw new Error(`URL did not return an image (${contentType}).`);
    }

    const buffer = await response.arrayBuffer();
    if (!buffer.byteLength) throw new Error("Image response was empty.");
    if (buffer.byteLength > MAX_MEDIA_IMAGE_BYTES) throw new Error("Image was too large to analyze.");

    return {
      ok: true,
      dataUrl: `data:${contentType};base64,${arrayBufferToBase64(buffer)}`,
      mimeType: contentType,
      label: meta.label || "image",
      sourceUrl: meta.sourceUrl || raw
    };
  } catch (error) {
    return { ok: false, error: error.message || "Could not fetch image." };
  } finally {
    clearTimeout(timeout);
  }
}
export function normalizeAnalysisImage(image) {
  if (!image?.dataUrl || !String(image.dataUrl).startsWith("data:image/")) {
    return { ok: false, error: "Frame did not contain image data." };
  }
  if (String(image.dataUrl).length > MAX_MEDIA_DATA_URL_BYTES) {
    return { ok: false, error: "Frame image was too large." };
  }
  return {
    ok: true,
    dataUrl: String(image.dataUrl),
    mimeType: image.mimeType || extractDataUrlMimeType(image.dataUrl) || "image/jpeg",
    label: String(image.label || "frame").slice(0, 80),
    sourceUrl: String(image.sourceUrl || ""),
    timestampSeconds: Number.isFinite(Number(image.timestampSeconds)) ? Number(image.timestampSeconds) : null,
    timestamp: String(image.timestamp || "")
  };
}
export function extractDataUrlMimeType(dataUrl) {
  return String(dataUrl || "").match(/^data:([^;,]+);base64,/i)?.[1] || "";
}
export function buildImageAnalysisPrompt(requestPrompt, target, context, options = {}) {
  const includeQuestion = options.includeQuestion !== false;
  const postContext = formatMediaPostContext(target, context, { includeQuestion, automatic: options.automatic });
  return [
    "Analyze the provided image for AskLocal as factual visual evidence for another model.",
    requestPrompt ? `User/model focus: ${requestPrompt}` : "",
    "Do not answer the user directly unless the focus explicitly asks for it. Describe only what is visible or strongly implied by visible context. Never invent people, text, logos, or off-image events.",
    "Prioritize concrete details that help evaluate claims: subject, actions, setting, layout, relationships, screenshot/UI context, meme/chart/document structure, symbols/logos, and notable visual cues.",
    "Transcribe readable on-screen text exactly when it matters; mark partial/uncertain OCR. Do not invent missing words.",
    "If this is a screenshot, separate page/app content from browser/UI chrome when relevant. For a screenshot of a post or chat, name each visible author exactly as shown next to their own words.",
    "Call out uncertainty. Avoid identifying private people unless the image or metadata clearly identifies them.",
    "Do not say who shared or posted this image; that is tracked separately.",
    "Keep the output compact and scannable. Avoid boilerplate and long raw OCR dumps unless the image is mostly text.",
    "Use this format:",
    "Summary: one sentence with the main visual point / claim-relevant content.",
    "Key visual details: 2-6 bullets with the most relevant objects, people, setting, actions, layout, and cues.",
    "Readable text: exact visible text that matters, grouped by location; write 'none' if there is no readable text.",
    "Context/uncertainty: brief notes about ambiguity, missing context, or likely interpretation vs. fact.",
    postContext ? `\n${postContext}` : "",
    "",
    "Image metadata:",
    JSON.stringify(describeMediaForModel(target), null, 2)
  ].filter(Boolean).join("\n");
}

/** Media fields that describe the file itself, never the post or person that shared it. */
export function describeMediaForModel(target) {
  return {
    type: target?.mediaType || target?.type || "",
    altText: target?.altText || "",
    width: target?.width ?? null,
    height: target?.height ?? null,
    durationSeconds: Number(target?.durationMs) > 0 ? Math.round(Number(target.durationMs) / 100) / 10 : null
  };
}

/**
 * Post/question context for vision models so they know what the media is attached to.
 *
 * Automatic analyses get none: they are cached by media identity and reused on every
 * post carrying the same file (reposts, quotes), so they must describe the media alone.
 * Focused (tool) analyses get the post the media is actually on — never the post the
 * user clicked, which is often a reply to it.
 */
export function formatMediaPostContext(target, context, options = {}) {
  if (options.automatic || context?.automaticMediaAnalysis) return "";
  const includeQuestion = options.includeQuestion !== false;
  const compact = Boolean(options.compact);
  const handle = String(target?.authorHandle || "").replace(/^@/, "");
  const postText = String(target?.postText || "").trim();
  const postCap = compact ? 320 : 900;
  const questionCap = compact ? 220 : 500;
  const lines = compact
    ? ["Post this media is attached to (orientation only):"]
    : ["Post this media is attached to (for orientation only — still describe what is visible):"];

  if (handle || postText) {
    lines.push(`${handle ? `@${handle}` : "Unknown author"}: ${postText || "(no post text)"}`.slice(0, postCap));
  } else {
    lines.push("(the post's text was not available)");
  }

  const question = String(context?.originalQuestion || "").trim();
  if (includeQuestion && question) {
    lines.push(`User question (focus only — do not answer): ${question}`.slice(0, questionCap));
  }

  return lines.join("\n");
}
export function formatAnalysisImageLabel(image, index) {
  const timestamp = image.timestamp || formatSeconds(image.timestampSeconds);
  const label = image.label || (timestamp ? "sampled video frame" : "image");
  return `Image ${index + 1}${timestamp ? ` at ${timestamp}` : ""}: ${label}`;
}
function formatInlineImageRole(role) {
  const key = String(role || "").trim().toLowerCase();
  if (!key) return "";
  if (key === "root_post" || key === "conversation_root") return "thread root";
  if (key === "selected_post") return "selected post";
  if (key === "parent_context") return "ancestor post";
  if (key === "quoted_post") return "quoted post";
  if (key === "top_liked_reply") return "top reply";
  if (key === "x_ranked_reply") return "ranked reply";
  if (key === "thread_comment") return "root comment";
  return key.replace(/_/g, " ");
}
export function formatInlineImageLabel(image, index) {
  const target = image?.target ?? {};
  const handle = String(target.authorHandle || "").replace(/^@/, "").trim();
  const roleLabel = formatInlineImageRole(target.role);
  const altText = String(target.altText || "").replace(/\s+/g, " ").trim();
  const location = roleLabel && handle
    ? `on the ${roleLabel} by @${handle}`
    : roleLabel
      ? `on the ${roleLabel}`
      : handle
        ? `by @${handle}`
        : "";
  const details = [
    location,
    altText ? `alt text: "${altText}"` : ""
  ].filter(Boolean).join("; ");
  return `Image ${index + 1}${details ? ` (${details})` : ""}. Use this image as primary context when it is relevant to the user's question.`;
}
export function resolveMediaProviderSettings(settings, kind) {
  const selected = getMediaModel(settings, kind);
  if (!selected?.model) {
    const label = kind === "videoMerge"
      ? "Video merge"
      : (kind === "video" ? "Video" : (kind === "audio" ? "Audio" : "Image"));
    throw new Error(`${label} model is required.`);
  }
  return {
    provider: selected.provider,
    endpoint: selected.endpoint,
    model: selected.model,
    apiKey: selected.apiKey || ""
  };
}
export function describeMediaProvider(settings, kind) {
  const selected = getMediaModel(settings, kind);
  if (!selected) return "not configured";
  const prefix = kind === "videoMerge"
    ? "videoMerge"
    : (kind === "video" ? "video" : (kind === "audio" ? "audio" : "image"));
  const useMain = !String(settings?.[`${prefix}ModelId`] || "").trim() || settings?.[`${prefix}UseBaseProvider`];
  const label = selected.name || selected.model || "model";
  return useMain ? `main:${label}` : label;
}
export async function callMediaAnalysisProvider(providerSettings, request) {
  return callOpenAICompatibleMediaAnalysis(providerSettings, request);
}
export async function callAudioAnalysisProvider(providerSettings, request) {
  return callOpenAICompatibleAudioAnalysis(providerSettings, request);
}

