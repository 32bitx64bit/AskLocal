import {
  getHostname
} from "../../lib/url.js";
import {
  normalizePlainText
} from "../../lib/text.js";
import {
  trimStitchedAnalysis
} from "../media/video.js";
import {
  capText
} from "../prompt/budget.js";
import {
  buildConversation,
  renderConversation
} from "../prompt/thread.js";
import {
  buildInspectableItems,
  lookupItemAlias,
  mediaAliasForTarget
} from "./inspectables.js";

/**
 * Tool results go back to the model as compact text in the same shape as the
 * prompt's own context lines ("[p5] (reply) @user (date, engagement): text"),
 * not as the raw executor objects. The raw objects repeat every post (a thread's
 * `posts` is the union of its other arrays), carry media URLs, metrics, and
 * bookkeeping fields, and came out ~8x larger than the content they held.
 */
export function renderToolResultForModel(name, result, context, { maxChars = 4000 } = {}) {
  if (!result || typeof result !== "object") return capText(String(result ?? ""), maxChars);
  if (result.duplicate) return String(result.note || "Duplicate tool call.");
  let text = "";
  try {
    text = renderByTool(name, result, context, maxChars);
  } catch {
    text = "";
  }
  if (!text) text = compactJson(result);
  const cap = name === "get" && result.batch ? Math.round(maxChars * 1.5) : maxChars;
  return capText(text, cap);
}

/**
 * Tool results from this answer, carried into the next user message so follow-ups
 * can build on what was already found. Opened pages, threads, and media analyses win
 * over search result lists when space runs out; output keeps call order.
 */
export function buildEvidenceDigest(entries, maxChars) {
  const list = Array.isArray(entries) ? entries.filter((entry) => entry?.text) : [];
  if (!list.length) return "";
  const ranked = list
    .map((entry, index) => ({ ...entry, index }))
    .sort((left, right) => left.priority - right.priority || left.index - right.index);
  const kept = [];
  let used = 0;
  for (const entry of ranked) {
    const room = Math.floor(maxChars) - used;
    if (room < 300) break;
    const text = capText(entry.text, room);
    kept.push({ ...entry, text });
    used += text.length + 2;
  }
  return kept
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.text)
    .join("\n\n");
}

/** Rank for the evidence carried into the next turn: opened sources beat result lists. */
export function evidencePriority(name) {
  if (name === "get" || name === "read_thread" || name === "analyze_image" || name === "analyze_video") return 1;
  if (name === "web_search" || name === "x_search") return 2;
  return 0;
}

function renderByTool(name, result, context, maxChars) {
  if (name === "get" || name === "read_thread") {
    return result.batch ? renderGetBatch(result, context, maxChars) : renderGetSingle(result, context, maxChars);
  }
  if (name === "web_search") return renderWebSearch(result);
  if (name === "x_search") return renderXSearch(result);
  if (name === "analyze_image" || name === "analyze_video") return renderMediaAnalysis(result, context, maxChars);
  if (name === "lookup") return renderLookup(result);
  if (name === "fetch") return renderFetch(result);
  return result.ok ? "" : renderError(result);
}

function renderError(result) {
  const lines = [`Error: ${String(result.error || "The tool call failed.").trim()}`];
  if (result.didYouMean?.length) {
    lines.push(`Did you mean: ${result.didYouMean.map(formatRefLine).join("; ")}`);
  }
  if (result.availablePosts?.length) {
    lines.push(`Posts you can open: ${result.availablePosts.map((ref) => `${ref.id}${ref.author ? ` ${ref.author}` : ""}`).join(", ")}`);
  }
  if (result.availableLinks?.length) {
    lines.push(`Links you can open: ${result.availableLinks.map((ref) => `${ref.id}${ref.title ? ` "${ref.title}"` : ""}`).join(", ")}`);
  }
  const media = [...(result.availableImages ?? []), ...(result.availableVideos ?? [])];
  if (media.length) {
    lines.push(`Media you can analyze: ${media.map((ref) => `${ref.id} (${ref.citeAs || ref.type || "media"})`).join(", ")}`);
  }
  return lines.join("\n");
}

function formatRefLine(ref) {
  const text = String(ref?.text || "").replace(/\s+/g, " ").slice(0, 80);
  return [ref?.id, ref?.author, text ? `"${text}"` : ""].filter(Boolean).join(" ");
}

function renderGetBatch(result, context, maxChars) {
  const results = Array.isArray(result.results) ? result.results : [];
  const perItem = Math.max(1200, Math.floor((maxChars * 1.5) / Math.max(1, results.length)) - 40);
  const header = [`Opened ${Number(result.opened || 0)} of ${Number(result.requested || results.length)}.`];
  if (result.skipped?.length) {
    header.push(`Not opened (over the per-turn limit of ${result.maxMultiLinks}): ${result.skipped.join(", ")}.`);
  }
  const parts = results.map((entry) => capText(renderGetSingle(entry, context, perItem), perItem));
  return [header.join(" "), ...parts].join("\n\n---\n\n");
}

function renderGetSingle(result, context, maxChars) {
  if (!result) return "";
  if (!result.ok) {
    if (result.type === "link") {
      const url = result.page?.url || result.target?.url || "";
      return `Could not read ${url || "the page"}: ${result.page?.error || result.error || "unknown error"}`;
    }
    return renderError(result);
  }
  if (result.type === "post") return renderThread(result.thread, context, maxChars);
  if (result.type === "link") return renderPage(result, context, maxChars);
  return "";
}

/** Format a URL concisely as host/path while stripping www and tracking query params. */
export function formatReadableUrlHint(value, maxChars = 85) {
  try {
    const url = new URL(String(value || ""));
    const host = url.hostname.replace(/^www\./i, "");
    const params = new URLSearchParams(url.search);
    for (const key of Array.from(params.keys())) {
      if (/^(?:utm_[a-z0-9_]+|fbclid|gclid|igshid|mc_cid|mc_eid|ref_src|ref_url)$/i.test(key)) {
        params.delete(key);
      }
    }
    const search = params.toString();
    const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
    const full = `${host}${path}${search ? `?${search}` : ""}`;
    return full.length > maxChars ? `${full.slice(0, maxChars - 1)}…` : full;
  } catch {
    const raw = String(value || "").trim();
    return raw.length > maxChars ? `${raw.slice(0, maxChars - 1)}…` : raw;
  }
}

function renderThread(thread, context, maxChars) {
  if (!thread) return "";
  // Assign short ids to the posts this read just added to the context.
  const available = buildInspectableItems(context);
  const aliasOf = (tweet) => lookupItemAlias(context, "p", tweet?.contextId || (tweet?.statusId ? `post:${tweet.statusId}` : ""));
  const header = `X post${thread.url ? ` ${thread.url}` : ""}:`;
  if (!thread.root) return `${header}\n${thread.error || "No readable posts were returned."}`;

  // Same reply tree as the prompt's own context, so a thread opened by a tool reads
  // the same way: who answers whom is stated, not left to guess.
  const mediaByPost = new Map();
  for (const item of available.media ?? []) {
    const list = mediaByPost.get(item.contextId) ?? [];
    list.push(item);
    mediaByPost.set(item.contextId, list);
  }
  const analysisByAlias = new Map();
  for (const read of context?.mediaAnalyses ?? []) {
    const alias = mediaAliasForTarget(context, read?.target);
    if (!alias) continue;
    const existing = analysisByAlias.get(alias);
    if (!existing || (!existing.ok && read.ok)) analysisByAlias.set(alias, read);
  }
  const extras = (tweet) => (mediaByPost.get(tweet?.contextId || `post:${tweet?.statusId}`) ?? [])
    .slice(0, 4)
    .map((item) => {
      const alt = item.altText ? ` (alt text: "${String(item.altText).replace(/\s+/g, " ").slice(0, 160)}")` : "";
      const head = `↳ ${item.mediaType} ${item.id}${alt}`;
      const read = analysisByAlias.get(item.id);
      if (!read) return `${head}: not analyzed`;
      if (!read.ok) return `${head}: could not be analyzed (${String(read.error || "unknown error").replace(/\s+/g, " ").slice(0, 160)})`;
      const lines = [`${head}, analysis:`];
      const visual = trimStitchedAnalysis(String(read.analysis || "").trim(), 900);
      lines.push(`  ${visual ? visual.replace(/\n/g, "\n  ") : "[no visual analysis returned]"}`);
      const audio = trimStitchedAnalysis(String(read.audioAnalysis || "").trim(), 450);
      if (audio) lines.push(`  Audio: ${audio.replace(/\n/g, "\n  ")}`);
      return lines.join("\n");
    });

  const threadTweets = [
    thread.root,
    thread.quoted,
    ...(thread.parents ?? []),
    ...(thread.posts ?? [])
  ].filter(Boolean);
  const threadLinks = [];
  const seenLinkIds = new Set();
  for (const tweet of threadTweets) {
    const candidates = [
      ...(tweet.links ?? []).map((link) => ({ url: link?.url, title: link?.displayUrl || link?.title || "" })),
      ...(tweet.card?.url ? [{ url: tweet.card.url, title: tweet.card.title || "" }] : [])
    ];
    for (const candidate of candidates) {
      if (!candidate.url) continue;
      const id = lookupItemAlias(context, "l", candidate.url);
      if (!id || seenLinkIds.has(id)) continue;
      seenLinkIds.add(id);
      const urlHint = formatReadableUrlHint(candidate.url) || getHostname(candidate.url) || candidate.url;
      const label = String(candidate.title || "").trim().slice(0, 100);
      threadLinks.push(`- ${id}: ${label && label !== urlHint ? `"${label}" ` : ""}(${urlHint})`);
      if (threadLinks.length >= 6) break;
    }
    if (threadLinks.length >= 6) break;
  }

  const conversation = buildConversation({ selected: thread.root, quoted: thread.quoted, thread });
  const text = renderConversation(conversation, {
    caps: {
      parents: 6,
      topLiked: 12,
      ranked: 0,
      rootReplies: 6,
      visible: 0,
      tweetChars: 400,
      currentChars: Math.min(4000, Math.max(800, Math.floor(maxChars * 0.4)))
    },
    aliasOf,
    extras
  });
  const linksBlock = threadLinks.length ? `\n\nLinks in this thread:\n${threadLinks.join("\n")}` : "";
  return `${header}\n${text || thread.error || "No readable posts were returned."}${linksBlock}`;
}

function renderPage(result, context, maxChars) {
  const page = result.page ?? {};
  const url = page.url || result.target?.url || "";
  const title = String(page.title || result.target?.title || "").trim();
  // Page links get short ids when the inspectable list is rebuilt.
  buildInspectableItems(context);
  const alias = lookupItemAlias(context, "l", result.target?.url || url) || lookupItemAlias(context, "l", url);
  const host = page.siteName || getHostname(url);
  const metaParts = [
    host,
    page.publishedAt ? `published ${String(page.publishedAt).trim()}` : "",
    page.author ? `by ${String(page.author).trim()}` : ""
  ].filter(Boolean);
  const meta = metaParts.join("; ");
  const header = `Page${alias ? ` ${alias}` : ""}: ${title ? `"${title}" ` : ""}${meta ? `(${meta}) — ` : ""}${url}`;

  const links = (page.links ?? []).slice(0, 6).map((link) => {
    const id = lookupItemAlias(context, "l", link.url);
    const urlHint = formatReadableUrlHint(link.url) || getHostname(link.url) || link.url;
    return `- ${id ? `${id}: ` : ""}${String(link.title || "").slice(0, 100)} (${urlHint})`;
  });
  const linksBlock = links.length ? `\nLinks on this page:\n${links.join("\n")}` : "";
  const text = normalizePlainText(page.text || page.description || "");
  const room = Math.max(600, maxChars - header.length - linksBlock.length - 10);
  return `${header}\n${capText(text, room) || "[no readable text]"}${linksBlock}`;
}

function renderWebSearch(result) {
  if (!result.ok) {
    if (result.challenge || /bot check|captcha/i.test(result.error || "")) {
      return "Web search was blocked by a bot check. Don't retry it; tell the user web search was blocked if it matters.";
    }
    return `Web search failed: ${result.error || "no results"}`;
  }
  const items = Array.isArray(result.results) ? result.results : [];
  const lines = [`Web results for "${result.query}":`];
  if (!items.length) lines.push("No results.");
  for (const item of items) {
    const urlHint = formatReadableUrlHint(item.url) || getHostname(item.url) || item.url;
    const snippet = String(item.snippet || "").replace(/\s+/g, " ").trim().slice(0, 360);
    lines.push(`- ${item.id}: ${String(item.title || urlHint).slice(0, 140)} (${urlHint})${snippet ? `\n  ${snippet}` : ""}`);
  }
  if (items.length) lines.push("Open the relevant results with get (several ids in one call) before relying on them.");
  return lines.join("\n");
}

function formatXSearchCues(item) {
  const cues = [];
  const mediaList = Array.isArray(item.media) ? item.media : [];
  const hasVideo = Boolean(item.hasVideo) || mediaList.some((m) => ["video", "movie"].includes(String(m?.type || m?.mediaType || "").toLowerCase()));
  const hasImage = Boolean(item.hasImage) || mediaList.some((m) => ["image", "photo", "gif"].includes(String(m?.type || m?.mediaType || "").toLowerCase()));
  const linkHosts = Array.isArray(item.linkHosts) && item.linkHosts.length
    ? item.linkHosts
    : (Array.isArray(item.links) ? item.links.map((l) => getHostname(l?.url || l)).filter(Boolean) : []);
  const quotedAuthor = String(item.quotedAuthorHandle || item.quoted?.authorHandle || "").replace(/^@/, "");
  const quotedStatusId = String(item.quotedStatusId || item.quoted?.statusId || "");
  if (hasVideo) cues.push("[video]");
  if (hasImage) cues.push("[image]");
  if (linkHosts.length) cues.push(`[links: ${linkHosts.slice(0, 3).join(", ")}]`);
  if (quotedAuthor) cues.push(`[quotes @${quotedAuthor}]`);
  else if (quotedStatusId) cues.push("[quotes post]");
  return cues.join(" ");
}

function renderXSearch(result) {
  if (!result.ok) return `X search failed: ${result.error || "no results"}`;
  const items = Array.isArray(result.results) ? result.results : [];
  const lines = [`X posts for "${result.query}":`];
  if (result.source === "x_search_web_fallback") {
    lines.push("(Note: live X search was unavailable; these are web-indexed snippets without dates or engagement — open with get for full context.)");
  }
  if (!items.length) lines.push("No results.");
  for (const item of items) {
    const author = item.authorHandle ? `@${item.authorHandle}` : item.displayName || "unknown author";
    const meta = [item.postedAt, item.engagement].filter(Boolean).join(", ");
    const rawText = String(item.text || "").replace(/\s+/g, " ").trim();
    const text = rawText.length > 400 ? `${rawText.slice(0, 400)}…` : rawText;
    const cues = formatXSearchCues(item);
    const suffix = [cues, item.textTruncated ? "[truncated]" : ""].filter(Boolean).join(" ");
    lines.push(`- [${item.id}] ${author}${meta ? ` (${meta})` : ""}: ${text || "[no readable text]"}${suffix ? ` ${suffix}` : ""}`);
  }
  if (items.length) lines.push("Open posts with get to read the full text and replies.");
  return lines.join("\n");
}

function describeMediaTarget(target, fallbackType) {
  const type = target?.type || target?.mediaType || fallbackType || "media";
  const handle = String(target?.authorHandle || "").replace(/^@/, "");
  return handle ? `${type} from @${handle}` : type;
}

function renderMediaAnalysis(result, context, maxChars) {
  const fallbackType = result.tool === "analyze_video" ? "video" : "image";
  if (!result.ok) return renderError(result);
  const citeAs = result.citeAs || describeMediaTarget(result.target, result.type || fallbackType);
  if (result.reusedFromContext || result.already_in_context) {
    return `The ${citeAs} was already analyzed; that analysis is earlier in this conversation.${result.summary ? ` Summary: ${result.summary}` : ""}`;
  }
  const alias = mediaAliasForTarget(context, result.target);
  const label = (result.type || fallbackType) === "video" ? "Video" : "Image";
  const lines = [`${label} analysis of the ${citeAs}${alias ? ` (${alias})` : ""}:`];
  const analysisCap = Math.floor(maxChars * (result.audioAnalysis ? 0.65 : 0.95));
  lines.push(trimStitchedAnalysis(String(result.analysis || "").trim(), analysisCap) || "[no visual analysis returned]");
  const audio = String(result.audioAnalysis || "").trim();
  if (audio) lines.push("Audio:", trimStitchedAnalysis(audio, Math.floor(maxChars * 0.3)));
  else if (result.audioError && !result.audioMergedIntoAnalysis) lines.push(`Audio could not be analyzed: ${result.audioError}`);
  return lines.join("\n");
}

function renderLookup(result) {
  if (!result.ok && !result.items?.length) return renderError(result);
  const lines = (result.items ?? []).map((item) => {
    const meta = [item.roleLabel, item.postedAt, item.engagement].filter(Boolean).join(", ");
    const text = String(item.text || item.postText || item.snippet || "").replace(/\s+/g, " ").trim().slice(0, 400);
    return `- ${item.id}: ${item.citeAs}${meta ? ` (${meta})` : ""}${text ? `: ${text}` : ""}${item.url ? ` ${item.url}` : ""}`;
  });
  if (result.missing?.length) lines.push(`Not found: ${result.missing.join(", ")}`);
  return lines.join("\n");
}

function renderFetch(result) {
  const lines = [];
  for (const post of result.posts ?? []) {
    const text = String(post.text || "").replace(/\s+/g, " ").slice(0, 120);
    lines.push(`- ${post.id}: @${post.authorHandle || "unknown"}${post.role ? ` (${post.role.replace(/_/g, " ")})` : ""}: ${text}`);
  }
  for (const link of result.links ?? []) {
    lines.push(`- ${link.id}: ${String(link.title || "").slice(0, 100)} (${getHostname(link.url) || link.url})`);
  }
  for (const media of result.media ?? []) {
    lines.push(`- ${media.id}: ${describeMediaTarget(media, media.mediaType)}`);
  }
  if (!lines.length) lines.push(result.note || "No items available.");
  return lines.join("\n");
}

function compactJson(value) {
  try {
    return JSON.stringify(value, (key, item) => {
      if (item === "" || item === null || (Array.isArray(item) && !item.length)) return undefined;
      return item;
    });
  } catch {
    return String(value);
  }
}
