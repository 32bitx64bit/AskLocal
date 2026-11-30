import { api } from "../api.js";
import {
  getHostname
} from "../../lib/url.js";
import {
  clampNumber,
  normalizeSearchQuery,
  uniqueBy
} from "../../lib/utils.js";
import {
  collectWebSearchInBackground
} from "../search/web-search.js";
import {
  collectSearchContextInBackground,
  collectXSearchInBackground
} from "../search/x-search.js";
import {
  normalizeSearchSource
} from "../settings.js";
import {
  aliasLinkItem,
  aliasPostItem,
  buildContextSearchQuery,
  buildInspectableLinkItem,
  buildInspectablePostItem
} from "../tools/inspectables.js";
import {
  isSearchToolEnabled
} from "../tools/registry.js";

function resolveSearchQuery(args, context) {
  const explicit = normalizeSearchQuery(args?.query);
  if (explicit) return explicit;
  return normalizeSearchQuery(
    buildContextSearchQuery(context?.originalQuestion, context).replace(/https?:\/\/\S+/g, " ")
  );
}

function attachXPostCues(item, post) {
  const media = Array.isArray(post?.media) ? post.media : [];
  const hasImage = Boolean(post?.hasImage) || media.some((m) => ["image", "photo", "gif"].includes(String(m?.type || m?.mediaType || "").toLowerCase()));
  const hasVideo = Boolean(post?.hasVideo) || media.some((m) => ["video", "movie"].includes(String(m?.type || m?.mediaType || "").toLowerCase()));
  const linkHosts = Array.isArray(post?.linkHosts) && post.linkHosts.length
    ? post.linkHosts
    : uniqueBy(
        [...(post?.links ?? []).map((l) => getHostname(l?.url)), post?.card?.url ? getHostname(post.card.url) : ""].filter(Boolean),
        (host) => host
      );
  if (hasImage) item.hasImage = true;
  if (hasVideo) item.hasVideo = true;
  if (linkHosts.length) item.linkHosts = linkHosts;
  if (post?.quotedAuthorHandle) item.quotedAuthorHandle = post.quotedAuthorHandle;
  if (post?.quotedStatusId) item.quotedStatusId = post.quotedStatusId;
  return item;
}

export async function xSearchTool(args, context, settings) {
  if (!isSearchToolEnabled(settings, "x")) {
    return { ok: false, tool: "x_search", error: "X search is disabled in AskLocal settings." };
  }

  const query = resolveSearchQuery(args, context);
  if (!query) return { ok: false, tool: "x_search", error: "Search query was empty." };

  const maxResults = clampNumber(args.max_results ?? args.maxResults ?? settings.maxBackgroundSearchResults, 1, 12, 6);
  const sort = String(args.sort || "top").trim().toLowerCase() === "latest" ? "latest" : "top";
  const search = await collectXSearchInBackground(query, maxResults, context, settings, { sort });
  const resultSource = search.source === "x_search_web_fallback" ? "x_search_web_fallback" : (search.source || "x_search");
  const posts = (search.posts ?? [])
    .map((post, index) => {
      const item = aliasPostItem(context, buildInspectablePostItem(post, resultSource, index));
      return item ? attachXPostCues(item, post) : null;
    })
    .filter(Boolean);
  const result = {
    ok: search.ok,
    tool: "x_search",
    query,
    sort,
    source: resultSource,
    url: search.url,
    collectedAt: search.collectedAt,
    results: posts,
    error: search.error || "",
    next: "Open the relevant posts with get to read the full text and replies."
  };

  context.searchResults.push({
    ok: result.ok,
    tool: "x_search",
    search: {
      ok: search.ok,
      query,
      source: "x",
      collectedAt: search.collectedAt ?? new Date().toISOString(),
      searches: [search]
    },
    results: posts
  });
  return result;
}
export async function webSearchTool(args, context, settings) {
  if (!isSearchToolEnabled(settings, "web")) {
    return { ok: false, tool: "web_search", error: "Browser web search is disabled in AskLocal settings." };
  }

  const query = resolveSearchQuery(args, context);
  if (!query) return { ok: false, tool: "web_search", error: "Search query was empty." };

  const maxResults = clampNumber(args.max_results ?? args.maxResults ?? settings.maxBackgroundSearchResults, 1, 12, 6);
  const search = await collectWebSearchInBackground(query, maxResults, settings, context?.abortSignal, context?.reportProgress);
  const links = (search.results ?? [])
    .map((link, index) => aliasLinkItem(context, buildInspectableLinkItem(link, search.source || "web_search", index)))
    .filter(Boolean);
  const challengeBlocked = Boolean(search.challenge) || /bot check|captcha/i.test(search.error || "");
  const result = {
    ok: search.ok,
    tool: "web_search",
    query,
    source: search.source || "web_search",
    url: search.url,
    title: search.title,
    collectedAt: search.collectedAt,
    results: links,
    error: search.error || "",
    challenge: search.challenge,
    next: challengeBlocked
      ? "Do not retry this query. Tell the user web search was blocked by a captcha/bot check."
      : "Open the relevant results with get before relying on them."
  };

  context.searchResults.push({
    ok: result.ok,
    tool: "web_search",
    search: {
      ok: search.ok,
      query,
      source: "web",
      collectedAt: search.collectedAt ?? new Date().toISOString(),
      searches: [search]
    },
    results: links
  });
  return result;
}
export async function searchContextTool(args, context, settings) {
  if (!settings.allowBackgroundSearch) {
    return { ok: false, error: "Background search is disabled in AskLocal settings." };
  }

  const query = resolveSearchQuery(args, context);
  if (!query) return { ok: false, error: "Search query was empty." };

  const source = normalizeSearchSource(args.source || settings.backgroundSearchSource);
  const maxResults = clampNumber(args.max_results ?? args.maxResults ?? settings.maxBackgroundSearchResults, 1, 12, 6);
  const search = await collectSearchContextInBackground(query, source, maxResults, context, settings);
  const result = {
    ok: search.ok,
    tool: "search_context",
    search
  };
  context.searchResults.push(result);
  return result;
}

