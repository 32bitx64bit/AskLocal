import { api } from "../api.js";
import {
  extractStatusIdFromUrl
} from "../../lib/url.js";
import {
  clampNumber,
  cloneJson,
  throwIfAborted,
  uniqueBy
} from "../../lib/utils.js";
import {
  getSettings,
  normalizeProfile
} from "../settings.js";
import {
  requestXGraphQL
} from "../x/graphql-client.js";
import {
  buildTweetDetailVariables,
  collectTweetsFromTweetDetail,
  compareTweetsByContextValue,
  extractXBottomCursor,
  extractXTopCursor
} from "../x/parse.js";
import {
  readUser,
  unwrapUser
} from "../x/schema.js";

export { extractXTopCursor };

/** Recent thread reads, so follow-ups and repeated gets skip the network. */
const X_CONTEXT_CACHE = new Map();
const X_CONTEXT_CACHE_TTL_MS = 3 * 60 * 1000;
const X_CONTEXT_CACHE_LIMIT = 24;

export async function collectXPostContextInBackground(target, options = {}, context = {}) {
  const statusId = String(target?.statusId || extractStatusIdFromUrl(target?.url) || "").trim();
  if (!statusId) {
    return {
      ok: false,
      source: "x_graphql_tweet_detail",
      error: "The requested X post did not have a status ID.",
      posts: []
    };
  }

  const maxReplies = clampNumber(options.maxReplies ?? options.maxPosts ?? 16, 1, 30, 16);
  const maxRankedReplies = clampNumber(options.maxRankedReplies ?? Math.min(8, maxReplies), 0, 20, Math.min(8, maxReplies));
  const maxPages = clampNumber(options.maxPages ?? (maxReplies >= 24 ? 3 : 2), 1, 4, 2);
  const cacheKey = `${statusId}:${maxReplies}:${maxRankedReplies}:${maxPages}`;
  const cached = X_CONTEXT_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < X_CONTEXT_CACHE_TTL_MS) return cloneJson(cached.result);

  const result = await collectXPostContextUncached(target, statusId, { maxReplies, maxRankedReplies, maxPages }, context);
  if (result?.ok) {
    X_CONTEXT_CACHE.delete(cacheKey);
    X_CONTEXT_CACHE.set(cacheKey, { at: Date.now(), result: cloneJson(result) });
    while (X_CONTEXT_CACHE.size > X_CONTEXT_CACHE_LIMIT) {
      X_CONTEXT_CACHE.delete(X_CONTEXT_CACHE.keys().next().value);
    }
  }
  return result;
}

const isUsableTweet = (tweet) => Boolean(
  tweet?.text || tweet?.media?.length || tweet?.article || tweet?.poll || tweet?.quotedStatusId
);

async function collectXPostContextUncached(target, statusId, limits, context) {
  const pages = [];
  const cursors = new Set();
  let cursor = "";

  for (let pageIndex = 0; pageIndex < limits.maxPages; pageIndex += 1) {
    throwIfAborted(context.abortSignal);
    const page = await requestXGraphQL(context, "TweetDetail", buildTweetDetailVariables(statusId, cursor));
    pages.push(page);

    if (pageIndex === 0) {
      const firstTweets = collectTweetsFromTweetDetail(page, { focalStatusId: statusId, pageIndex: 0 });
      const focal = firstTweets.find((tweet) => tweet.statusId === statusId || tweet.repostStatusId === statusId);
      const hasRoot = focal?.conversationId && firstTweets.some((tweet) => tweet.statusId === focal.conversationId);
      if (focal?.replyToStatusId && focal.conversationId && !hasRoot) {
        const topCursor = extractXTopCursor(page);
        if (topCursor && !cursors.has(topCursor)) {
          cursors.add(topCursor);
          try {
            const topPage = await requestXGraphQL(context, "TweetDetail", buildTweetDetailVariables(statusId, topCursor));
            pages.unshift(topPage);
          } catch {
            // Top-cursor expansion is best-effort.
          }
        }
      }
    }

    const nextCursor = extractXBottomCursor(page);
    if (!nextCursor || cursors.has(nextCursor)) break;
    cursors.add(nextCursor);
    cursor = nextCursor;
  }

  // When the selected post is a comment, the TweetDetail above is focused on that
  // comment: it returns the ancestor chain and replies *to the comment*, but not the
  // original post's own comment section. Fetch one page focused on the conversation
  // root so the model sees the whole thread it is reasoning about.
  const rootStatusId = findRootStatusId(pages, statusId);
  const focalActualId = findFocalActualStatusId(pages, statusId);
  let rootPage = null;
  if (rootStatusId && rootStatusId !== statusId && rootStatusId !== focalActualId) {
    try {
      rootPage = await requestXGraphQL(context, "TweetDetail", buildTweetDetailVariables(rootStatusId));
    } catch {
      // Root-thread expansion is best-effort; the comment-focused context still stands.
    }
  }
  return assembleXPostContext({ pages, rootPage, target, statusId, limits });
}
function findFocalActualStatusId(pages, statusId) {
  for (const [pageIndex, page] of (pages ?? []).entries()) {
    const selected = collectTweetsFromTweetDetail(page, { focalStatusId: statusId, pageIndex })
      .find((tweet) => tweet.statusId === statusId || tweet.repostStatusId === statusId);
    if (selected) return selected.statusId || statusId;
  }
  return "";
}
/** Conversation root of the focal post, or "" when the page does not contain it. */
export function findRootStatusId(pages, statusId) {
  for (const [pageIndex, page] of (pages ?? []).entries()) {
    const selected = collectTweetsFromTweetDetail(page, { focalStatusId: statusId, pageIndex })
      .find((tweet) => tweet.statusId === statusId || tweet.repostStatusId === statusId);
    if (selected) return selected.conversationId || selected.statusId || statusId;
  }
  return "";
}
/**
 * Turn raw TweetDetail pages (and optionally the page focused on the thread root) into
 * the thread the prompt is built from. Pure: no network, so it can be tested on fixtures.
 */
export function assembleXPostContext({ pages, rootPage = null, target = null, statusId, limits = {} }) {
  const maxReplies = limits.maxReplies ?? 16;
  const maxRankedReplies = limits.maxRankedReplies ?? 8;

  const rawTweets = (pages ?? []).flatMap((page, pageIndex) => collectTweetsFromTweetDetail(page, {
    focalStatusId: statusId,
    pageIndex
  }));
  const quotedTweets = rawTweets.filter((tweet) => tweet.sourceRole === "quoted_post" && tweet.quotedByStatusId);
  const tweets = uniqueBy(
    rawTweets.filter((tweet) => tweet.sourceRole !== "quoted_post"),
    (tweet) => tweet.statusId || tweet.contextId
  );

  const byId = new Map(tweets.filter((tweet) => tweet.statusId).map((tweet) => [tweet.statusId, tweet]));
  const selected = byId.get(statusId)
    ?? tweets.find((tweet) => tweet.repostStatusId === statusId)
    ?? null;
  const selectedId = selected?.statusId || statusId;
  const rootStatusId = selected?.conversationId || selectedId;
  const root = selected
    ? {
      ...selected,
      threadRole: selected.statusId === rootStatusId ? "root_post" : "selected_post",
      visibleRole: selected.statusId === rootStatusId ? "root_post" : "selected_post"
    }
    : null;

  const quoted = quotedTweets.find((tweet) => (
    tweet.quotedByStatusId === statusId
    || (selectedId && tweet.quotedByStatusId === selectedId)
  )) ?? null;

  // Ancestors: follow reply-to links up from the selected post, then add any standalone
  // entries X placed above it (covers a link whose target we do not have the id for).
  const ancestors = collectAncestors(selected, tweets, byId);
  const ancestorIds = new Set(ancestors.map((tweet) => tweet.statusId));
  const parents = ancestors.map((tweet, index) => ({
    ...tweet,
    threadRole: tweet.statusId === rootStatusId ? "conversation_root" : "parent_context",
    visibleRole: tweet.statusId === rootStatusId ? "conversation_root" : "parent_context",
    sequenceIndex: index
  }));

  const replyCandidates = tweets
    .filter((tweet) => tweet.statusId && tweet.statusId !== statusId && tweet.statusId !== selectedId && tweet.statusId !== rootStatusId)
    .filter((tweet) => !ancestorIds.has(tweet.statusId) && tweet.sourceRole !== "quoted_post")
    .filter((tweet) => tweet.conversationId === rootStatusId || tweet.sourceRole === "reply_or_comment")
    .filter(isUsableTweet);
  // Replies are picked by X's ranking / popularity, so a picked reply often answers one
  // that was not picked. Pull those in too or the thread falls apart into orphans.
  const connectBoundary = new Set([statusId, selectedId, rootStatusId, ...ancestorIds]);

  const rankedReplies = withConnectingReplies(
    uniqueBy(replyCandidates, (tweet) => tweet.statusId).slice(0, maxRankedReplies),
    byId,
    connectBoundary
  ).map((tweet, index) => ({
    ...tweet,
    threadRole: "x_ranked_reply",
    visibleRole: "x_ranked_reply",
    sequenceIndex: index
  }));

  const selfReplies = collectSelfThreadChain(selectedId, selected?.authorHandle, replyCandidates);
  const topPicked = uniqueBy(
    [...selfReplies, ...[...replyCandidates].sort(compareTweetsByContextValue)],
    (tweet) => tweet.statusId
  ).slice(0, maxReplies);
  const topLikedReplies = withConnectingReplies(topPicked, byId, connectBoundary).map((tweet, index) => ({
    ...tweet,
    threadRole: "top_liked_reply",
    visibleRole: "top_liked_reply",
    sequenceIndex: index
  }));

  let conversationRoot = null;
  let rootReplies = [];
  let rootQuotedTweets = [];
  if (root && rootPage && rootStatusId && rootStatusId !== statusId && rootStatusId !== selectedId) {
    try {
      const rawRootTweets = collectTweetsFromTweetDetail(rootPage, {
        focalStatusId: rootStatusId,
        pageIndex: 0
      });
      rootQuotedTweets = rawRootTweets.filter((tweet) => tweet.sourceRole === "quoted_post" && tweet.quotedByStatusId);
      const rootTweets = uniqueBy(
        rawRootTweets.filter((tweet) => tweet.sourceRole !== "quoted_post"),
        (tweet) => tweet.statusId || tweet.contextId
      );
      const knownIds = new Set(tweets.map((tweet) => tweet.statusId).filter(Boolean));
      if (statusId) knownIds.add(statusId);
      if (selectedId) knownIds.add(selectedId);

      const foundRoot = rootTweets.find((tweet) => tweet.statusId === rootStatusId) ?? null;
      conversationRoot = foundRoot
        ? { ...foundRoot, threadRole: "conversation_root", visibleRole: "conversation_root" }
        : null;

      const rootById = new Map(rootTweets.filter((tweet) => tweet.statusId).map((tweet) => [tweet.statusId, tweet]));
      const rootReplyPool = rootTweets
        .filter((tweet) => tweet.statusId && tweet.statusId !== rootStatusId && !knownIds.has(tweet.statusId))
        .filter((tweet) => tweet.sourceRole !== "quoted_post")
        .filter((tweet) => tweet.conversationId === rootStatusId || tweet.sourceRole === "reply_or_comment")
        .filter(isUsableTweet);
      const rootSelfReplies = collectSelfThreadChain(rootStatusId, conversationRoot?.authorHandle, rootReplyPool);
      const pickedRootReplies = uniqueBy(
        [...rootSelfReplies, ...[...rootReplyPool].sort(compareTweetsByContextValue)],
        (tweet) => tweet.statusId
      ).slice(0, maxReplies);
      rootReplies = withConnectingReplies(pickedRootReplies, rootById, new Set([rootStatusId, ...knownIds]))
        .map((tweet, index) => ({
          ...tweet,
          threadRole: "thread_comment",
          visibleRole: "thread_comment",
          sequenceIndex: index
        }));
    } catch {
      // Root-thread expansion is best-effort; the comment-focused context above still stands.
    }
  }

  const includedPosts = [
    conversationRoot,
    ...parents,
    root,
    ...topLikedReplies,
    ...rankedReplies,
    ...rootReplies
  ].filter(Boolean);
  const includedIds = new Set(includedPosts.map((tweet) => tweet.statusId).filter(Boolean));
  if (statusId) includedIds.add(statusId);
  const includedQuotes = uniqueBy(
    [...quotedTweets, ...rootQuotedTweets]
      .filter((tweet) => includedIds.has(tweet.quotedByStatusId))
      .map((tweet) => ({ ...tweet, threadRole: "quoted_post", visibleRole: "quoted_post" })),
    (tweet) => `${tweet.quotedByStatusId}:${tweet.statusId || tweet.contextId}`
  );
  const focalQuoteKey = quoted ? `${quoted.quotedByStatusId}:${quoted.statusId || quoted.contextId}` : "";
  const otherQuotes = includedQuotes.filter(
    (tweet) => `${tweet.quotedByStatusId}:${tweet.statusId || tweet.contextId}` !== focalQuoteKey
  );

  // Reading order (thread root first, then down the chain to the selected post and its
  // replies): the short ids handed out later (p1, p2, ...) then follow the thread.
  const posts = uniqueBy([
    conversationRoot,
    ...parents,
    root,
    quoted ? { ...quoted, threadRole: "quoted_post", visibleRole: "quoted_post" } : null,
    ...topLikedReplies,
    ...rankedReplies,
    ...rootReplies,
    ...otherQuotes
  ].filter(Boolean), (tweet) => (
    tweet.sourceRole === "quoted_post"
      ? `quote:${tweet.quotedByStatusId}:${tweet.statusId || tweet.contextId}`
      : (tweet.statusId || tweet.contextId)
  ));

  const result = {
    ok: Boolean(root),
    source: "x_graphql_tweet_detail",
    rootStatusId,
    focalStatusId: statusId,
    url: root?.url || target?.url || (statusId ? `https://x.com/i/web/status/${statusId}` : ""),
    collectedAt: new Date().toISOString(),
    sampledPostCount: tweets.length + rootReplies.length,
    pageCount: (pages ?? []).length,
    root,
    conversationRoot,
    parents,
    quoted,
    rankedReplies,
    topLikedReplies,
    rootReplies,
    posts,
    error: root ? "" : "X returned timeline data, but the selected post was not found."
  };
  return result;
}
/** Continuous self-reply chain by `authorHandle` starting under `startId`, in thread order. */
function collectSelfThreadChain(startId, authorHandle, candidates) {
  const handle = String(authorHandle || "").replace(/^@/, "").toLowerCase();
  if (!startId || !handle) return [];
  const byParent = new Map();
  for (const tweet of candidates) {
    if (String(tweet.authorHandle || "").replace(/^@/, "").toLowerCase() !== handle) continue;
    const parentId = tweet.replyToStatusId || "";
    if (!parentId) continue;
    const list = byParent.get(parentId) ?? [];
    list.push(tweet);
    byParent.set(parentId, list);
  }
  const chain = [];
  const seen = new Set([startId]);
  const queue = [startId];
  while (queue.length && chain.length < 20) {
    const parentId = queue.shift();
    const children = (byParent.get(parentId) ?? [])
      .sort((left, right) => Number(left.entryOrder ?? 0) - Number(right.entryOrder ?? 0));
    for (const child of children) {
      if (!child.statusId || seen.has(child.statusId)) continue;
      seen.add(child.statusId);
      chain.push(child);
      queue.push(child.statusId);
    }
  }
  return chain;
}
/** Posts above `selected`, root first: reply-to links where we have the post, entry order otherwise. */
function collectAncestors(selected, tweets, byId) {
  if (!selected) return [];
  const found = new Map();
  let cursor = selected;
  for (let depth = 0; cursor?.replyToStatusId && depth < 40; depth += 1) {
    const parent = byId.get(cursor.replyToStatusId);
    if (!parent || found.has(parent.statusId) || parent.statusId === selected.statusId) break;
    found.set(parent.statusId, parent);
    cursor = parent;
  }
  for (const tweet of tweets) {
    if (tweet.sourceRole !== "parent_context" || !tweet.statusId) continue;
    if (tweet.statusId === selected.statusId) continue;
    if (!found.has(tweet.statusId)) found.set(tweet.statusId, tweet);
  }
  return [...found.values()].sort((left, right) => Number(left.entryOrder ?? 0) - Number(right.entryOrder ?? 0));
}
/** `picked` plus the in-between replies that connect each one to the post it answers. */
function withConnectingReplies(picked, byId, boundaryIds) {
  const out = new Map(picked.filter((tweet) => tweet?.statusId).map((tweet) => [tweet.statusId, tweet]));
  for (const tweet of picked) {
    let parent = byId.get(tweet?.replyToStatusId);
    for (let guard = 0; parent && guard < 20; guard += 1) {
      if (boundaryIds.has(parent.statusId) || out.has(parent.statusId)) break;
      if (parent.sourceRole !== "quoted_post" && isUsableTweet(parent)) out.set(parent.statusId, parent);
      parent = byId.get(parent.replyToStatusId);
    }
  }
  return [...out.values()];
}
export async function collectProfileInBackground(handle, maxPosts, context = {}) {
  const cleanHandle = String(handle || "").replace(/^@/, "").trim();
  const url = `https://x.com/${cleanHandle}`;
  if (!cleanHandle) return { handle: "", url, error: "Profile handle missing.", recentPosts: [] };
  if (!context?.sourceTabId) {
    return { handle: cleanHandle, url, error: "No X tab available for profile lookup.", recentPosts: [] };
  }
  try {
    const data = await requestXGraphQL(context, "UserByScreenName", {
      screen_name: cleanHandle,
      withSafetyModeUserFields: true
    });
    const userNode = unwrapUser(data?.data?.user);
    if (!userNode) {
      return { handle: cleanHandle, url, error: "Profile not found or unavailable.", recentPosts: [] };
    }
    const user = readUser(userNode);
    const bio = String(userNode?.legacy?.description || "").trim().slice(0, 500);
    return {
      handle: user.handle || cleanHandle,
      displayName: user.name || "",
      bio,
      recentPosts: [],
      fetchedAt: new Date().toISOString(),
      source: "x_graphql_user_by_screen_name",
      url,
      error: ""
    };
  } catch (error) {
    return { handle: cleanHandle, url, error: error.message || "Profile lookup failed.", recentPosts: [] };
  }
}
export async function cacheProfileContext(payload) {
  const profile = normalizeProfile(payload.profile);
  if (!profile?.handle) return { ok: false, error: "Profile handle missing." };

  const settings = await getSettings();
  if (!settings.cacheVisitedProfiles) return { ok: true, skipped: true };

  await api.storage.local.set({
    [`profile:${profile.handle.toLowerCase()}`]: {
      ...profile,
      cachedAt: new Date().toISOString()
    }
  });
  return { ok: true };
}
export async function collectThreadInBackground(target, maxPosts, context = {}) {
  try {
    return await collectXPostContextInBackground(target, {
      maxReplies: maxPosts,
      maxRankedReplies: Math.min(10, maxPosts),
      maxPages: maxPosts >= 24 ? 3 : 2
    }, context);
  } catch (error) {
    return {
      ok: false,
      source: "x_graphql_tweet_detail",
      rootStatusId: target?.statusId || extractStatusIdFromUrl(target?.url) || "",
      url: target?.url || "",
      error: error.message || "Could not read X post context.",
      posts: []
    };
  }
}

