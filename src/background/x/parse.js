import { api } from "../api.js";
import {
  expandXShortUrls,
  normalizePlainText
} from "../../lib/text.js";
import {
  extractStatusIdFromUrl,
  normalizePotentialHttpUrl,
  normalizeSourceUrl,
  normalizeTweetImageUrlForBackground
} from "../../lib/url.js";
import {
  clampNumber,
  formatCompactNumber,
  uniqueBy
} from "../../lib/utils.js";
import {
  extractTweetVideoMediaId,
  normalizePlayableTweetAudioUrl,
  normalizePlayableTweetVideoUrl
} from "../media/video.js";
import {
  isNoteTweetExpandable,
  readArticle,
  readCommunityNote,
  readMediaKeys,
  readMediaSource,
  readNoteTweet,
  readPoll,
  readQuotedPermalink,
  readQuotedTweet,
  readRepostedTweet,
  readTweetAuthor,
  readTweetId,
  unwrapTweet
} from "./schema.js";

export function buildTweetDetailVariables(statusId, cursor = "") {
  const variables = {
    focalTweetId: String(statusId),
    with_rux_injections: false,
    rankingMode: "Relevance",
    includePromotedContent: false,
    withCommunity: true,
    withQuickPromoteEligibilityTweetFields: true,
    withBirdwatchNotes: true,
    withVoice: true
  };
  if (cursor) variables.cursor = cursor;
  return variables;
}
export function collectTweetsFromTweetDetail(data, meta = {}) {
  const tweets = [];
  const entries = extractXTimelineEntries(data);
  entries.forEach((entry, entryIndex) => {
    const entryId = String(entry?.entryId || "");
    if (/^promoted/i.test(entryId)) return;
    const content = entry.content ?? {};
    const sourceRole = inferXEntrySourceRole(entry, meta.focalStatusId);
    const itemContents = [];
    if (content.itemContent) itemContents.push(content.itemContent);
    if (Array.isArray(content.items)) {
      content.items.forEach((item) => {
        if (/^promoted/i.test(String(item?.entryId || ""))) return;
        if (item?.item?.itemContent) itemContents.push(item.item.itemContent);
      });
    }

    itemContents.forEach((itemContent, itemIndex) => {
      if (itemContent?.promotedMetadata) return;
      collectXTweetResult(itemContent.tweet_results?.result, {
        ...meta,
        entryIndex,
        itemIndex,
        entryId,
        sourceRole
      }, tweets);
    });
  });
  return tweets;
}
export function collectTweetsFromXObject(data, meta = {}) {
  const tweets = [];
  const seen = new WeakSet();
  const walk = (node, path = "") => {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (node.promotedMetadata) return;

    const result = unwrapXTweetResult(node.tweet_results?.result || node);
    if (result?.legacy && (result.rest_id || result.legacy.id_str)) {
      const tweet = normalizeXTweetResult(result, {
        ...meta,
        entryId: path,
        entryIndex: tweets.length
      });
      if (tweet) {
        const owner = readRepostedTweet(result) ?? result;
        const quotedRaw = readQuotedTweet(owner);
        if (quotedRaw) {
          const quoted = normalizeXTweetResult(quotedRaw, {
            ...meta,
            sourceRole: "quoted_post",
            quotedByStatusId: tweet.statusId
          });
          if (quoted) {
            tweet.quotedAuthorHandle = quoted.authorHandle || tweet.quotedAuthorHandle || "";
            tweet.quotedText = String(quoted.text || "").slice(0, 280);
          }
        }
        tweets.push(tweet);
      }
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "quoted_status_result" || key === "retweeted_status_result") continue;
      if (value && typeof value === "object") walk(value, path ? `${path}.${key}` : key);
    }
  };
  walk(data);
  return tweets;
}
export function buildPostFromXSearchFallback(result, index = 0) {
  const url = normalizePotentialHttpUrl(result?.url || "");
  const statusId = extractStatusIdFromUrl(url);
  if (!statusId) return null;
  const firstSegment = new URL(url).pathname.split("/").filter(Boolean)[0] || "";
  const authorHandle = firstSegment.toLowerCase() === "i" ? "" : firstSegment;
  const text = normalizePlainText([result.title, result.snippet].filter(Boolean).join("\n")).slice(0, 900);
  return {
    contextId: `post:${statusId}`,
    statusId,
    authorHandle,
    displayName: "",
    url,
    text,
    postedAt: "",
    engagement: "",
    socialContext: "",
    textTruncated: false,
    links: [],
    card: null,
    videoSubtitles: [],
    media: [],
    searchRole: "x_search_result",
    sequenceIndex: index
  };
}
export function extractXTimelineEntries(data) {
  const instructions = data?.data?.threaded_conversation_with_injections_v2?.instructions;
  if (!Array.isArray(instructions)) return [];
  return instructions.flatMap((instruction) => Array.isArray(instruction.entries) ? instruction.entries : []);
}
export function extractXBottomCursor(data) {
  const entries = extractXTimelineEntries(data);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (/cursor-bottom/i.test(entry?.entryId || "") || entry?.content?.cursorType === "Bottom") {
      return String(entry?.content?.value || "");
    }
  }
  return "";
}
export function extractXTopCursor(data) {
  const entries = extractXTimelineEntries(data);
  for (const entry of entries) {
    if (/cursor-top/i.test(entry?.entryId || "") || entry?.content?.cursorType === "Top") {
      return String(entry?.content?.value || "");
    }
  }
  return "";
}
export function inferXEntrySourceRole(entry, focalStatusId) {
  const entryId = String(entry?.entryId || "");
  if (entryId === `tweet-${focalStatusId}`) return "root_post";
  if (entryId.startsWith("conversationthread-")) return "reply_or_comment";
  // Any other standalone `tweet-` entry sits above the focal post: the chain of posts
  // it replies to, in order. (Promoted and related-post entries use other prefixes.)
  if (entryId.startsWith("tweet-")) return "parent_context";
  return "";
}
export function collectXTweetResult(result, meta, output) {
  const tweetResult = unwrapXTweetResult(result);
  const tweet = normalizeXTweetResult(tweetResult, meta);
  if (!tweet) return;

  // A repost's quote belongs to the reposted post, which normalizeXTweetResult returned.
  const owner = readRepostedTweet(tweetResult) ?? tweetResult;
  const quoted = normalizeXTweetResult(readQuotedTweet(owner), {
    ...meta,
    sourceRole: "quoted_post",
    quotedByStatusId: tweet.statusId
  });
  if (quoted?.authorHandle) tweet.quotedAuthorHandle = quoted.authorHandle;
  output.push(tweet);
  if (quoted) output.push(quoted);
}
export function unwrapXTweetResult(result) {
  return unwrapTweet(result);
}
export function normalizeXTweetResult(result, meta = {}) {
  if (!result || typeof result !== "object") return null;
  // A repost carries the reposter as its author and "RT @x: …" as its text. The post
  // that matters is the original, credited to its own author; who reposted it is kept
  // on the side.
  const reposted = readRepostedTweet(result);
  if (reposted) {
    const reposter = readTweetAuthor(result);
    const original = normalizeXTweetResult(reposted, meta);
    if (!original) return null;
    return {
      ...original,
      repostedBy: reposter.handle,
      repostStatusId: readTweetId(result)
    };
  }

  const legacy = result.legacy ?? {};
  const statusId = readTweetId(result);
  if (!statusId) return null;
  const note = readNoteTweet(result);
  const article = readArticle(result);
  const poll = readPoll(result);
  const communityNote = readCommunityNote(result);
  const quotedRaw = readQuotedTweet(result);
  const quotedStatusId = String(legacy.quoted_status_id_str || readTweetId(quotedRaw) || "");
  if (!legacy.full_text && !legacy.conversation_id_str && !note && !article && !poll && !quotedStatusId) return null;

  const user = extractXTweetUser(result);
  const rawLinks = extractXTweetLinks(result);
  const quotePermalink = quotedStatusId ? readQuotedPermalink(result) : "";
  const quoteExpanded = quotedStatusId ? String(legacy.quoted_status_permalink?.expanded || "").trim() : "";
  const noteText = note?.text || "";
  let rawText = noteText || legacy.full_text || "";
  if (quotePermalink) rawText = rawText.split(quotePermalink).join("");
  if (quoteExpanded && quoteExpanded !== quotePermalink) rawText = rawText.split(quoteExpanded).join("");
  const { text: visibleText, replyingTo } = splitReplyPrefix(stripMediaShortUrls(rawText, legacy), legacy, !noteText);
  const text = expandXShortUrls(normalizePlainText(visibleText), rawLinks);
  const filteredLinks = rawLinks.filter((link) => {
    if (!quotedStatusId) return true;
    if (quotePermalink && (link.url === quotePermalink || link.expandedUrl === quotePermalink)) return false;
    if (quoteExpanded && (link.url === quoteExpanded || link.expandedUrl === quoteExpanded)) return false;
    return true;
  });
  const metrics = {
    replies: Number(legacy.reply_count || 0),
    reposts: Number(legacy.retweet_count || 0),
    quotes: Number(legacy.quote_count || 0),
    likes: Number(legacy.favorite_count || 0),
    bookmarks: Number(legacy.bookmark_count || 0),
    views: Number(result.views?.count || 0)
  };
  const contextId = `post:${statusId}`;
  const quotedAuthorHandle = quotedRaw ? readTweetAuthor(quotedRaw).handle : "";

  return {
    contextId,
    statusId,
    conversationId: String(legacy.conversation_id_str || ""),
    authorId: user.id,
    authorHandle: user.handle,
    displayName: user.displayName,
    authorVerified: user.verified,
    url: user.handle ? `https://x.com/${user.handle}/status/${statusId}` : `https://x.com/i/web/status/${statusId}`,
    text,
    postedAt: parseXCreatedAt(legacy.created_at),
    engagement: formatXEngagement(metrics),
    metrics,
    socialContext: "",
    hasNoteTweet: Boolean(noteText),
    textTruncated: Boolean(legacy.truncated || (!noteText && isNoteTweetExpandable(result))),
    links: filteredLinks.map((link) => ({
      url: link.expandedUrl || link.url,
      displayUrl: link.displayUrl || link.expandedUrl || link.url
    })),
    card: extractXTweetCard(result, rawLinks),
    communityNote,
    article,
    poll,
    videoSubtitles: [],
    media: extractXTweetMedia(result, { contextId, statusId, authorHandle: user.handle }),
    sourceRole: meta.sourceRole || "",
    quotedByStatusId: meta.quotedByStatusId || "",
    // Who this post answers. Without these a thread is just a bag of posts and the
    // model has to guess which reply is aimed at which.
    replyToStatusId: String(legacy.in_reply_to_status_id_str || ""),
    replyToHandle: String(legacy.in_reply_to_screen_name || "").replace(/^@/, ""),
    replyingTo,
    quotedStatusId,
    quotedAuthorHandle,
    // Position in the TweetDetail response (page, entry, item), used to put the
    // ancestor chain back in order.
    entryOrder: Number(meta.pageIndex || 0) * 1000 + Number(meta.entryIndex || 0) + Number(meta.itemIndex || 0) / 100,
    sequenceIndex: meta.entryIndex ?? 0
  };
}
/**
 * X appends the t.co link of attached photos/videos to the post text. It carries no
 * meaning, and a post that is only an image read as "just a link" to the model.
 */
export function stripMediaShortUrls(text, legacy) {
  let output = String(text || "");
  const media = [...(legacy?.entities?.media ?? []), ...(legacy?.extended_entities?.media ?? [])];
  for (const item of media) {
    if (item?.url) output = output.split(item.url).join("");
  }
  return output;
}
/**
 * Replies start with the @handles of everyone in the chain; X hides them in the UI and
 * records where the visible text begins (display_text_range, in Unicode code points).
 * Move them out of the text and into `replyingTo`, so the text is what the author wrote.
 * Only a prefix made purely of @mentions is ever removed.
 */
export function splitReplyPrefix(text, legacy, allowRange = true) {
  const value = String(text || "");
  const range = legacy?.display_text_range;
  if (!allowRange || !legacy?.in_reply_to_status_id_str || !Array.isArray(range) || !(range[0] > 0)) {
    return { text: value, replyingTo: [] };
  }
  const prefix = Array.from(value).slice(0, range[0]).join("");
  if (!/^(?:\s*@\w{1,15})+\s*$/.test(prefix)) return { text: value, replyingTo: [] };
  const handles = [...prefix.matchAll(/@(\w{1,15})/g)].map((match) => match[1]);
  return {
    text: value.slice(prefix.length),
    replyingTo: uniqueBy(handles, (handle) => handle.toLowerCase())
  };
}
export function extractXTweetUser(result) {
  const user = readTweetAuthor(result);
  return { id: user.id, handle: user.handle, displayName: user.name, verified: user.verified };
}
export function extractXTweetLinks(result) {
  const legacy = result?.legacy ?? {};
  const note = readNoteTweet(result) ?? {};
  const urls = [
    ...(legacy.entities?.urls ?? []),
    ...(note.entity_set?.urls ?? [])
  ];
  return uniqueBy(urls.map((item) => {
    const expandedUrl = normalizePotentialHttpUrl(item.expanded_url || item.expandedUrl || item.url);
    const url = normalizePotentialHttpUrl(item.url || expandedUrl);
    if (!expandedUrl && !url) return null;
    return {
      url: url || expandedUrl,
      expandedUrl: expandedUrl || url,
      displayUrl: String(item.display_url || item.displayUrl || expandedUrl || url || "").replace(/\s+/g, "").slice(0, 180)
    };
  }).filter(Boolean), (link) => link.expandedUrl || link.url).slice(0, 8);
}
export function extractXTweetCard(result, rawLinks = []) {
  const values = result?.card?.legacy?.binding_values;
  if (!Array.isArray(values)) return null;
  const map = new Map(values.map((item) => [item?.key, item?.value]));
  let cardUrl = normalizePotentialHttpUrl(
    map.get("card_url")?.string_value
    || map.get("website_url")?.string_value
    || ""
  );
  if (!cardUrl) return null;
  try {
    if (new URL(cardUrl).hostname === "t.co") {
      const matched = rawLinks.find((link) => link.url === cardUrl && link.expandedUrl);
      if (matched) cardUrl = matched.expandedUrl;
    }
  } catch {
    // Keep cardUrl as-is.
  }
  const title = map.get("title")?.string_value
    || map.get("site")?.string_value
    || map.get("domain")?.string_value
    || "";
  const description = String(map.get("description")?.string_value || "").trim().slice(0, 300);
  return { url: cardUrl, title: String(title).slice(0, 240), description };
}
export function extractXTweetMedia(result, meta) {
  const legacy = result?.legacy ?? {};
  const mediaItems = [
    ...(legacy.extended_entities?.media ?? []),
    ...(legacy.entities?.media ?? [])
  ];

  return uniqueBy(mediaItems.map((item, index) => normalizeXMediaEntity(item, meta, index)).filter(Boolean), (item) => `${item.mediaType}:${item.url || item.srcUrl || item.id}`).slice(0, 8);
}
export function normalizeXMediaEntity(item, meta, index) {
  const xType = String(item?.type || "").toLowerCase();
  const isVideo = xType === "video" || xType === "animated_gif";
  const imageUrl = normalizeTweetImageUrlForBackground(item?.media_url_https || item?.media_url || "");
  const rawVideoUrls = isVideo
    ? uniqueBy((item.video_info?.variants ?? [])
      .map((variant) => ({
        url: normalizePlayableTweetVideoUrl(variant?.url),
        bitrate: Number(variant?.bitrate || 0)
      }))
      .filter((variant) => variant.url)
      .sort((left, right) => Number(right.bitrate || 0) - Number(left.bitrate || 0))
      .map((variant) => variant.url), (url) => normalizeSourceUrl(url))
    : [];
  const rawAudioUrls = isVideo
    ? uniqueBy((item.video_info?.variants ?? [])
      .map((variant) => ({
        url: normalizePlayableTweetAudioUrl(variant?.url),
        bitrate: Number(variant?.bitrate || 0)
      }))
      .filter((variant) => variant.url)
      .sort((left, right) => Number(right.bitrate || 0) - Number(left.bitrate || 0))
      .map((variant) => variant.url), (url) => normalizeSourceUrl(url))
    : [];

  if (!imageUrl && !rawVideoUrls.length) return null;
  const mediaType = isVideo ? "video" : "image";
  const id = `media:${meta.contextId}:${mediaType}:${index + 1}`;
  const keys = readMediaKeys(item);
  const source = readMediaSource(item);
  // Media reused from someone else's post: credit the person who first posted it.
  const fromElsewhere = source.sourceStatusId && source.sourceStatusId !== meta.statusId;
  return {
    mediaKey: keys.mediaKey,
    sourceStatusId: fromElsewhere ? source.sourceStatusId : "",
    sourceHandle: fromElsewhere ? source.sourceHandle : "",
    durationMs: Number(item.video_info?.duration_millis || 0) || null,
    id,
    type: mediaType,
    mediaType,
    url: imageUrl || rawVideoUrls[0] || "",
    imageUrl: mediaType === "image" ? imageUrl : "",
    posterUrl: mediaType === "video" ? imageUrl : "",
    srcUrl: mediaType === "video" ? rawVideoUrls[0] || "" : "",
    rawVideoUrls,
    rawAudioUrls,
    mediaId: String(keys.mediaId || extractTweetVideoMediaId(imageUrl || rawVideoUrls[0]) || ""),
    altText: String(item.ext_alt_text || "").slice(0, 500),
    label: "",
    width: Number(item.original_info?.width || item.sizes?.large?.w || 0) || null,
    height: Number(item.original_info?.height || item.sizes?.large?.h || 0) || null,
    sequenceIndex: index
  };
}
export function compareTweetsByContextValue(left, right) {
  const leftMetrics = left.metrics ?? {};
  const rightMetrics = right.metrics ?? {};
  return Number(rightMetrics.likes || 0) - Number(leftMetrics.likes || 0)
    || Number(rightMetrics.replies || 0) - Number(leftMetrics.replies || 0)
    || Number(rightMetrics.reposts || 0) - Number(leftMetrics.reposts || 0);
}
export function formatCompiledTweet(tweet, options = {}) {
  if (!tweet) return "";
  const longId = tweet.contextId || (tweet.statusId ? `post:${tweet.statusId}` : "");
  const id = options.aliasOf?.(tweet) || longId;
  const author = tweet.authorHandle ? `@${tweet.authorHandle}` : tweet.displayName || "unknown author";
  const role = formatThreadRoleLabel(tweet.threadRole || tweet.visibleRole || tweet.searchRole);
  const meta = [tweet.postedAt, tweet.engagement].filter(Boolean).join(", ");
  const maxChars = clampNumber(options.maxChars, 100, 4000, 900);
  const text = normalizePlainText(tweet.text || "").slice(0, maxChars) || "[no readable text]";
  const flags = [];
  (Array.isArray(tweet.media) ? tweet.media : []).forEach((item) => {
    const mediaType = item?.type || item?.mediaType;
    const mediaAuthor = item?.authorHandle
      ? `@${String(item.authorHandle).replace(/^@/, "")}`
      : author;
    if (mediaType === "video") {
      const hasSubtitles = Boolean(item.videoSubtitles?.length || tweet.videoSubtitles?.length);
      flags.push(
        `[video from ${mediaAuthor}${hasSubtitles ? " with subtitles" : ""}]`
      );
    } else if (mediaType === "image") {
      const alt = String(item.altText || "").trim().slice(0, 140);
      flags.push(
        `[image from ${mediaAuthor}${alt ? `: ${alt}` : ""}]`
      );
    }
  });
  if (tweet.card?.url) {
    flags.push(`[link card: ${[tweet.card.title, tweet.card.url].filter(Boolean).join(" ")}]`.slice(0, 220));
  }
  if (tweet.textTruncated) flags.push(id ? `[truncated: get ${id} for full text]` : "[truncated]");
  const head = [id ? `[${id}]` : "", role ? `(${role})` : "", author].filter(Boolean).join(" ");
  return `${head}${meta ? ` (${meta})` : ""}: ${text}${flags.length ? ` ${flags.join(" ")}` : ""}`;
}
export function formatThreadRoleLabel(role) {
  const key = String(role || "").trim().toLowerCase();
  if (!key) return "";
  if (key === "root_post" || key === "conversation_root") return "thread root";
  if (key === "selected_post") return "selected";
  if (key === "parent_context") return "ancestor";
  if (key === "quoted_post") return "quoted";
  if (key === "top_liked_reply") return "top reply";
  if (key === "x_ranked_reply") return "ranked reply";
  if (key === "thread_comment") return "root comment";
  return key.replace(/_/g, " ");
}
export function formatCompiledSubtitles(tweet, maxChars) {
  const cap = clampNumber(maxChars, 100, 12000, 2400);
  const groups = Array.isArray(tweet?.videoSubtitles) ? tweet.videoSubtitles : [];
  const lines = [];
  let remaining = cap;
  for (const group of groups) {
    if (remaining <= 0) break;
    const text = (group.cues ?? []).map((cue) => cue?.text).filter(Boolean).join(" ");
    if (!text) continue;
    const label = [group.source || "Video subtitles", group.language].filter(Boolean).join(", ");
    const full = `${label}: ${text}`;
    const line = full.slice(0, remaining);
    lines.push(line.length < full.length ? `${line}…` : line);
    remaining -= line.length;
  }
  return lines.join("\n");
}
export function formatXEngagement(metrics = {}) {
  return [
    ["replies", metrics.replies],
    ["reposts", metrics.reposts],
    ["quotes", metrics.quotes],
    ["likes", metrics.likes],
    ["bookmarks", metrics.bookmarks],
    ["views", metrics.views]
  ]
    .filter(([, value]) => Number(value) > 0)
    .map(([label, value]) => `${formatCompactNumber(value)} ${label}`)
    .join(", ");
}
export function parseXCreatedAt(value) {
  const raw = String(value || "");
  if (!raw) return "";
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? raw.slice(0, 80) : date.toISOString();
}

