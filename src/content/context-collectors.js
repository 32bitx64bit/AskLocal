import { api } from "./api.js";
import {
  sleep,
  stableHash,
  uniqueBy
} from "./dom-utils.js";
import {
  sendMessage
} from "./runtime.js";
import {
  state
} from "./state.js";
import {
  extractTweet,
  waitForArticleContent
} from "./tweet-extract.js";
import {
  extractStatusIdFromUrl
} from "./tweet-media.js";
import {
  queryTweetArticles,
  shouldSkipArticle
} from "./tweet-mount.js";

export async function collectThreadContext(payload = {}) {
  const maxPosts = Math.max(1, Math.min(Number(payload.maxPosts ?? 16), 30));
  const scrollPasses = Math.max(0, Math.min(Number(payload.scrollPasses ?? 2), 5));
  const rootStatusId = String(payload.statusId || extractStatusIdFromUrl(location.href) || "");

  await waitForArticleContent(2500);
  for (let index = 0; index < scrollPasses; index += 1) {
    const posts = collectThreadArticles(rootStatusId);
    if (posts.length >= maxPosts) break;
    window.scrollBy({ top: Math.round(window.innerHeight * 0.85), left: 0, behavior: "instant" });
    await sleep(700);
  }

  const posts = collectThreadArticles(rootStatusId).slice(0, maxPosts);
  return {
    source: "background_thread_read",
    url: location.href,
    rootStatusId,
    collectedAt: new Date().toISOString(),
    posts
  };
}
export async function collectSearchContext(payload = {}) {
  const maxPosts = Math.max(1, Math.min(Number(payload.maxPosts ?? 8), 20));
  const scrollPasses = Math.max(0, Math.min(Number(payload.scrollPasses ?? 1), 4));
  const query = String(payload.query || "");

  await waitForArticleContent(3000);
  for (let index = 0; index < scrollPasses; index += 1) {
    const posts = collectSearchArticles();
    if (posts.length >= maxPosts) break;
    window.scrollBy({ top: Math.round(window.innerHeight * 0.85), left: 0, behavior: "instant" });
    await sleep(700);
  }

  return {
    source: "x_search",
    query,
    url: location.href,
    collectedAt: new Date().toISOString(),
    posts: collectSearchArticles().slice(0, maxPosts)
  };
}
const RESERVED_X_ROUTES = new Set([
  "home", "explore", "notifications", "messages", "bookmarks", "settings",
  "search", "compose", "i", "jobs", "lists", "communities", "premium",
  "grok", "tos", "privacy", "login", "signup"
]);

export function collectSearchArticles() {
  const tweets = queryTweetArticles()
    .filter((article) => !shouldSkipArticle(article))
    .map((article, index) => ({
      ...extractTweet(article),
      searchRole: "x_search_result",
      sequenceIndex: index
    }))
    .filter((tweet) => tweet.text || tweet.media?.length || tweet.videoSubtitles?.length);

  return uniqueBy(tweets, (tweet) => tweet.statusId || tweet.contextId);
}
export function collectThreadArticles(rootStatusId) {
  const tweets = queryTweetArticles()
    .filter((article) => !shouldSkipArticle(article))
    .map((article, index) => {
      const tweet = extractTweet(article);
      const isRoot = rootStatusId && tweet.statusId === rootStatusId;
      return {
        ...tweet,
        threadRole: isRoot ? "root_post" : index === 0 ? "thread_context_or_parent" : "reply_or_comment"
      };
    })
    .filter((tweet) => tweet.text || tweet.media?.length || tweet.videoSubtitles?.length);

  return uniqueBy(tweets, (tweet) => tweet.statusId || tweet.contextId);
}
export function cacheVisibleProfile() {
  const match = location.pathname.match(/^\/([^/?#]+)\/?$/);
  if (!match) return;
  const routeHandle = match[1];
  if (RESERVED_X_ROUTES.has(routeHandle.toLowerCase())) return;
  const userNameText = document.querySelector('[data-testid="UserName"]')?.innerText
    ?? document.querySelector('[data-testid="UserName"]')?.textContent
    ?? "";
  const visibleHandle = userNameText
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("@"))
    ?.replace(/^@/, "") ?? "";
  if (!visibleHandle || visibleHandle.toLowerCase() !== routeHandle.toLowerCase()) return;

  const now = Date.now();
  if (now - (state.lastProfileCacheAt ?? 0) < 4000) return;
  const profile = collectProfileContext(5);
  if (!profile.handle || (!profile.bio && profile.recentPosts.length === 0)) return;
  const cacheKey = stableHash(JSON.stringify([profile.handle, profile.bio, profile.recentPosts]));
  if (cacheKey === state.lastProfileCacheKey) return;
  state.lastProfileCacheAt = now;
  state.lastProfileCacheKey = cacheKey;
  sendMessage({ type: "CACHE_PROFILE_CONTEXT", payload: { profile } });
}
export function collectProfileContext(maxPosts) {
  const handle = location.pathname.split("/").filter(Boolean)[0] ?? "";
  if (!handle || RESERVED_X_ROUTES.has(handle.toLowerCase())) {
    return { handle: "", displayName: "", bio: "", recentPosts: [] };
  }
  const cleanHandle = handle.toLowerCase();
  const recentPosts = queryTweetArticles()
    .filter((article) => !shouldSkipArticle(article))
    .map((article) => extractTweet(article))
    .filter((tweet) => (
      Boolean(tweet?.text)
      && tweet.authorHandle?.toLowerCase() === cleanHandle
      && !/\breposted$/i.test(tweet.socialContext || "")
    ))
    .map((tweet) => tweet.text)
    .slice(0, maxPosts);

  const userNameText = document.querySelector('[data-testid="UserName"]')?.innerText
    ?? document.querySelector('[data-testid="UserName"]')?.textContent
    ?? "";
  const displayName = userNameText.split("\n").map((line) => line.trim()).find((line) => line && !line.startsWith("@")) ?? "";
  const bio = (document.querySelector('[data-testid="UserDescription"]')?.innerText
    ?? document.querySelector('[data-testid="UserDescription"]')?.textContent
    ?? "").trim();

  return { handle, displayName, bio, recentPosts };
}

