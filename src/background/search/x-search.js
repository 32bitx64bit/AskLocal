import { api } from "../api.js";
import {
  clampNumber,
  normalizeSearchQuery,
  uniqueBy
} from "../../lib/utils.js";
import {
  collectWebSearchInBackground
} from "../search/web-search.js";
import {
  normalizeSearchSource
} from "../settings.js";
import {
  requestXGraphQL
} from "../x/graphql-client.js";
import {
  buildPostFromXSearchFallback,
  collectTweetsFromXObject
} from "../x/parse.js";

export async function collectSearchContextInBackground(query, source, maxResults, context = {}, settings = {}, options = {}) {
  const normalizedQuery = normalizeSearchQuery(query);
  const normalizedSource = normalizeSearchSource(source);
  const resultLimit = clampNumber(maxResults, 1, 12, 6);
  const searches = [];

  if (!normalizedQuery) {
    return {
      ok: false,
      query: "",
      source: normalizedSource,
      collectedAt: new Date().toISOString(),
      searches: [],
      error: "Search query was empty."
    };
  }

  if (normalizedSource === "x" || normalizedSource === "both") {
    searches.push(await collectXSearchInBackground(normalizedQuery, resultLimit, context, settings, options));
  }

  if (normalizedSource === "web" || normalizedSource === "both") {
    searches.push(await collectWebSearchInBackground(normalizedQuery, resultLimit, settings, context?.abortSignal, context?.reportProgress));
  }

  return {
    ok: searches.some((search) => search.ok),
    query: normalizedQuery,
    source: normalizedSource,
    collectedAt: new Date().toISOString(),
    searches
  };
}
export async function collectXSearchInBackground(query, maxResults, context = {}, settings = {}, options = {}) {
  const sort = String(options?.sort || "top").trim().toLowerCase() === "latest" ? "latest" : "top";
  const product = sort === "latest" ? "Latest" : "Top";
  const url = sort === "latest"
    ? `https://x.com/search?q=${encodeURIComponent(query)}&src=typed_query&f=live`
    : `https://x.com/search?q=${encodeURIComponent(query)}&src=typed_query`;
  const limit = clampNumber(maxResults, 1, 12, 6);
  let graphError = "";

  try {
    const data = await requestXGraphQL(context, "SearchTimeline", {
      rawQuery: query,
      count: Math.max(limit * 2, 12),
      querySource: "typed_query",
      product
    });
    const rawTweets = collectTweetsFromXObject(data, { sourceRole: "x_search_result" });
    const quotedAuthorByStatusId = new Map();
    for (const tweet of rawTweets) {
      if (tweet.sourceRole === "quoted_post" && tweet.quotedByStatusId && tweet.authorHandle) {
        quotedAuthorByStatusId.set(tweet.quotedByStatusId, tweet.authorHandle);
      }
    }
    const posts = uniqueBy(
      rawTweets.filter((tweet) => tweet.sourceRole !== "quoted_post"),
      (tweet) => tweet.statusId || tweet.contextId
    )
      .slice(0, limit)
      .map((tweet, index) => {
        const quotedAuthorHandle = tweet.quotedAuthorHandle || quotedAuthorByStatusId.get(tweet.statusId) || "";
        return {
          ...tweet,
          ...(quotedAuthorHandle ? { quotedAuthorHandle } : {}),
          searchRole: "x_search_result",
          sequenceIndex: index
        };
      });
    if (posts.length) {
      return {
        ok: true,
        source: "x_graphql_search",
        query,
        sort,
        url,
        collectedAt: new Date().toISOString(),
        posts,
        error: ""
      };
    }
    graphError = "X GraphQL search returned no readable posts.";
  } catch (error) {
    graphError = error.message || "X GraphQL search failed.";
  }

  const allowedSource = normalizeSearchSource(settings?.backgroundSearchSource);
  if (allowedSource !== "both" && allowedSource !== "web") {
    return {
      ok: false,
      source: "x_search",
      query,
      sort,
      url,
      collectedAt: new Date().toISOString(),
      posts: [],
      error: graphError
    };
  }

  const fallback = await collectWebSearchInBackground(`${query} site:x.com`, limit, settings, context?.abortSignal, context?.reportProgress);
  const posts = (fallback.results ?? [])
    .map((result, index) => buildPostFromXSearchFallback(result, index))
    .filter(Boolean)
    .slice(0, limit);

  return {
    ok: posts.length > 0,
    source: posts.length ? "x_search_web_fallback" : "x_search",
    query,
    sort,
    url,
    collectedAt: new Date().toISOString(),
    posts,
    error: posts.length ? graphError : graphError || fallback.error || "No readable X search results were found."
  };
}

