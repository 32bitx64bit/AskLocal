import "./helpers/browser-stub.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSearchQuery } from "../src/lib/utils.js";
import { isLikelySearchNoiseUrl } from "../src/lib/url.js";
import {
  cleanReadableText,
  isReadableJunkLine,
  removeJunkHtml
} from "../src/lib/text.js";
import {
  extractReadableHtml,
  fetchReadableUrl
} from "../src/background/web/readable.js";
import {
  WEB_SEARCH_CACHE,
  collectWebSearchInBackground,
  parseDuckDuckGoResults
} from "../src/background/search/web-search.js";
import {
  collectXSearchInBackground
} from "../src/background/search/x-search.js";
import {
  X_CLIENT_SCRIPT_CACHE,
  X_OPERATION_CACHE
} from "../src/background/x/graphql-client.js";
import {
  webSearchTool,
  xSearchTool
} from "../src/background/tools/search.js";
import { X_SEARCH_TOOL } from "../src/background/tools/schemas.js";
import {
  findExistingThreadRead,
  findExistingWebRead
} from "../src/background/tools/fetch-get.js";
import {
  formatReadableUrlHint,
  renderToolResultForModel
} from "../src/background/tools/render.js";
import {
  FAVICON_CACHE,
  buildResponseSources
} from "../src/background/response/sources.js";

function makeBaseContext(overrides = {}) {
  return {
    originalQuestion: "",
    currentTweet: null,
    quotedTweet: null,
    visibleThread: [],
    xPostContext: null,
    deepThreads: [],
    webReads: [],
    searchResults: [],
    mediaAnalyses: [],
    ...overrides
  };
}

test("normalizeSearchQuery preserves URLs while fallback strips them", async () => {
  assert.equal(
    normalizeSearchQuery("  site:example.com   https://example.com/a/b?x=1  "),
    "site:example.com https://example.com/a/b?x=1"
  );

  WEB_SEARCH_CACHE.clear();
  const originalFetch = globalThis.fetch;
  const requestedUrls = [];
  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      text: async () => `
        <div class="result">
          <a href="https://news.example.com/story" class="result__a">Story Title</a>
          <div class="result__snippet">Detailed story snippet text.</div>
        </div>
      `
    };
  };

  try {
    const context = makeBaseContext({
      originalQuestion: "Check https://spam.example/url quantum computing breakthrough"
    });
    const settings = { allowBackgroundSearch: true, backgroundSearchSource: "web", webSearchEngines: ["duckduckgo"] };

    const explicit = await webSearchTool({ query: "https://arxiv.org/abs/2401.00001 summary" }, context, settings);
    assert.equal(explicit.query, "https://arxiv.org/abs/2401.00001 summary");

    const fallback = await webSearchTool({}, context, settings);
    assert.equal(fallback.query, "Check quantum computing breakthrough");
    assert.ok(requestedUrls[0].includes(encodeURIComponent("https://arxiv.org/abs/2401.00001 summary")));
    assert.ok(!requestedUrls[1].includes("https://spam.example/url"));
  } finally {
    globalThis.fetch = originalFetch;
    WEB_SEARCH_CACHE.clear();
  }
});

test("isLikelySearchNoiseUrl allows Yahoo Finance/News and Google Scholar/Docs/Cloud while blocking SERP/login hosts", () => {
  assert.equal(isLikelySearchNoiseUrl("https://finance.yahoo.com/quote/NVDA"), false);
  assert.equal(isLikelySearchNoiseUrl("https://news.yahoo.com/world"), false);
  assert.equal(isLikelySearchNoiseUrl("https://scholar.google.com/scholar?q=llm"), false);
  assert.equal(isLikelySearchNoiseUrl("https://docs.google.com/document/d/123"), false);
  assert.equal(isLikelySearchNoiseUrl("https://cloud.google.com/vertex-ai"), false);

  assert.equal(isLikelySearchNoiseUrl("https://www.google.com/search?q=test"), true);
  assert.equal(isLikelySearchNoiseUrl("https://accounts.google.com/signin"), true);
  assert.equal(isLikelySearchNoiseUrl("https://policies.google.com/privacy"), true);
  assert.equal(isLikelySearchNoiseUrl("https://search.yahoo.com/search?p=test"), true);
  assert.equal(isLikelySearchNoiseUrl("https://example.com/login"), true);
});

test("parseDuckDuckGoResults handles href-before-class and throws on bot-check anomaly modal", () => {
  const html = `
    <div class="result">
      <div class="result__body">
        <a href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fpost" class="result__a">First Result</a>
        <a class="result__snippet">A concise snippet for the first result.</a>
      </div>
    </div>
  `;
  const parsed = parseDuckDuckGoResults(html, 5);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].url, "https://example.org/post");
  assert.equal(parsed[0].title, "First Result");

  assert.throws(
    () => parseDuckDuckGoResults(`<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo</div>`, 5),
    /bot check|anomaly modal/i
  );
});

test("collectWebSearchInBackground sets challenge=unresolved only when every failed engine was challenge-blocked and caches hits", async () => {
  WEB_SEARCH_CACHE.clear();
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;

  try {
    // One engine fails with bot check, another fails with HTTP 500 -> NOT all challenges.
    const originalTabs = globalThis.chrome.tabs;
    const originalScripting = globalThis.chrome.scripting;
    globalThis.chrome.scripting = undefined;
    globalThis.chrome.tabs = { ...originalTabs, executeScript: undefined };

    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      text: async () => "Server Error"
    });
    const mixed = await collectWebSearchInBackground("mixed fail query", 5, {
      webSearchEngines: ["duckduckgo"]
    });
    assert.equal(mixed.ok, false);
    assert.equal(mixed.challenge, undefined);

    // DDG anomaly modal only -> challenge: "unresolved"
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => `<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo</div>`
    });
    const blocked = await collectWebSearchInBackground("ddg bot query", 5, {
      webSearchEngines: ["duckduckgo"]
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.challenge, "unresolved");

    // Successful fetch is cached for identical repeat searches
    globalThis.fetch = async () => {
      fetchCount += 1;
      return {
        ok: true,
        status: 200,
        text: async () => `<div class="result"><a href="https://example.com/a" class="result__a">Alpha</a></div>`
      };
    };
    const first = await collectWebSearchInBackground("cache me", 5, { webSearchEngines: ["duckduckgo"] });
    const second = await collectWebSearchInBackground("cache me", 5, { webSearchEngines: ["duckduckgo"] });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(fetchCount, 1);

    globalThis.chrome.tabs = originalTabs;
    globalThis.chrome.scripting = originalScripting;
  } finally {
    globalThis.fetch = originalFetch;
    WEB_SEARCH_CACHE.clear();
  }
});

test("text.js & readable.js preserve layout classes, nested role=main, headers, metadata, and table values", () => {
  const html = `
    <html>
      <head>
        <meta content="2026-11-12" property="article:published_time">
        <meta content="Jane Doe" name="author">
        <meta content="Example News" property="og:site_name">
        <meta content="Story summary here" name="description">
        <script type="application/ld+json">
          {"@type":"NewsArticle","datePublished":"2026-11-12T08:00:00Z","author":{"name":"LD Author"}}
        </script>
      </head>
      <body>
        <header class="site-header"><nav><a href="/home">Home</a></nav></header>
        <div class="layout has-sidebar">
          <div class="no-paywall">
            <div class="cookie-banner"><div>We use cookies</div><p>Accept cookies</p></div>
            <div role="main">
              <div class="hero-banner">
                <article>
                  <header>
                    <h1>Breakthrough Headline</h1>
                    <p>By Jane Doe</p>
                  </header>
                  <div class="inner-box">
                    <p>Browser cookies are small HTTP state tokens used by web servers for sessions.</p>
                    <p>The company updated its privacy policy to clarify data retention rules.</p>
                    <p>Additional reporting confirms the findings across three independent laboratories worldwide.</p>
                  </div>
                </article>
              </div>
            </div>
          </div>
        </div>
      </body>
    </html>
  `;

  const cleanedHtml = removeJunkHtml(html);
  assert.ok(!cleanedHtml.includes("Accept cookies"));
  assert.ok(cleanedHtml.includes("Breakthrough Headline"));
  assert.ok(cleanedHtml.includes("has-sidebar"));
  assert.ok(cleanedHtml.includes("no-paywall"));

  const extracted = extractReadableHtml(html, "https://news.example.com/story", 4000);
  assert.equal(extracted.publishedAt, "2026-11-12");
  assert.equal(extracted.author, "Jane Doe");
  assert.equal(extracted.siteName, "Example News");
  assert.equal(extracted.description, "Story summary here");
  assert.ok(extracted.text.includes("Breakthrough Headline"));
  assert.ok(extracted.text.includes("Browser cookies are small HTTP state tokens"));
  assert.ok(extracted.text.includes("updated its privacy policy"));

  // JSON-LD fallback when meta tags are absent
  const jsonLdOnly = extractReadableHtml(`
    <html><head><script type="application/ld+json">
      {"@graph":[{"datePublished":"2026-10-05","author":[{"name":"Alice"},{"name":"Bob"}]}]}
    </script></head><body><article><p>${"Long enough article sentence for extraction. ".repeat(8)}</p></article></body></html>
  `, "https://example.com/a", 4000);
  assert.equal(jsonLdOnly.publishedAt, "2026-10-05");
  assert.equal(jsonLdOnly.author, "Alice, Bob");

  // cleanReadableText & isReadableJunkLine edge cases
  const tableText = cleanReadableText("Feature A\nYes\n2026\nFeature B\nYes\n2026\nUS\nAI\n42\n|\nWe use cookies to track you.");
  assert.deepEqual(tableText.split("\n"), ["Feature A", "Yes", "2026", "Feature B", "Yes", "2026", "US", "AI", "42"]);
  assert.equal(isReadableJunkLine("42"), false);
  assert.equal(isReadableJunkLine("US"), false);
  assert.equal(isReadableJunkLine("•"), true);
});

test("fetchReadableUrl rejects PDF/binary, detects SPA/bot shells, and follows meta refresh redirects", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Reject application/pdf
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      url: "https://example.com/report.pdf",
      headers: new Headers({ "content-type": "application/pdf" }),
      text: async () => "%PDF-1.7..."
    });
    const pdfRes = await fetchReadableUrl("https://example.com/report.pdf", 4000);
    assert.equal(pdfRes.ok, false);
    assert.match(pdfRes.error, /Unsupported content type \(application\/pdf\)/);

    // 2. Detect X JS-required shell
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      url: "https://x.com/user/status/1",
      headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
      text: async () => `<html><body><p>JavaScript is not available. Please enable JavaScript to continue.</p><div id="root"></div></body></html>`
    });
    const spaRes = await fetchReadableUrl("https://x.com/user/status/1", 4000);
    assert.equal(spaRes.ok, false);
    assert.match(spaRes.error, /JavaScript/i);

    // 3. Follow <meta http-equiv="refresh"> and use final redirected URL for relative links
    globalThis.fetch = async (targetUrl) => {
      if (String(targetUrl).startsWith("https://t.co/")) {
        return {
          ok: true,
          status: 200,
          url: "https://t.co/abc123",
          headers: new Headers({ "content-type": "text/html" }),
          text: async () => `<html><head><meta http-equiv="refresh" content="0;URL='https://publisher.example.com/2026/news/final-story'"></head></html>`
        };
      }
      return {
        ok: true,
        status: 200,
        url: "https://publisher.example.com/2026/news/final-story",
        headers: new Headers({ "content-type": "text/html" }),
        text: async () => `
          <html><head><title>Final Story</title></head>
          <body>
            <article>
              <p>${"Substantial reporting content from the destination publisher page. ".repeat(6)}</p>
              <a href="/related-report">Read Full Report</a>
            </article>
          </body></html>
        `
      };
    };
    const redirectRes = await fetchReadableUrl("https://t.co/abc123", 4000);
    assert.equal(redirectRes.ok, true);
    assert.equal(redirectRes.url, "https://publisher.example.com/2026/news/final-story");
    assert.equal(redirectRes.links[0]?.url, "https://publisher.example.com/related-report");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("findExistingThreadRead and findExistingWebRead ignore failed reads", () => {
  const context = makeBaseContext({
    webReads: [{ ok: false, target: { url: "https://example.com/fail" }, page: { ok: false, url: "https://example.com/fail" } }],
    deepThreads: [{ ok: false, target: { statusId: "999", url: "https://x.com/u/status/999" } }]
  });
  assert.equal(findExistingWebRead(context, "https://example.com/fail"), null);
  assert.equal(findExistingThreadRead(context, { statusId: "999", url: "https://x.com/u/status/999" }), null);
});

test("renderWebSearch, renderPage, renderThread, and renderXSearch format URLs, metadata, media, and fallback notes", () => {
  assert.equal(
    formatReadableUrlHint("https://www.nytimes.com/2026/11/12/world/story-slug?utm_source=x&id=42"),
    "nytimes.com/2026/11/12/world/story-slug?id=42"
  );

  const context = makeBaseContext();
  const webOut = renderToolResultForModel("web_search", {
    ok: true,
    query: "climate report",
    results: [
      {
        id: "l1",
        title: "UN Climate Report",
        url: "https://www.reuters.com/world/climate-report-2026?utm_medium=social",
        snippet: "A".repeat(320)
      }
    ]
  }, context);
  assert.ok(webOut.includes("(reuters.com/world/climate-report-2026)"));
  assert.ok(webOut.includes("A".repeat(300)));

  const pageResult = {
    ok: true,
    type: "link",
    target: { url: "https://www.reuters.com/world/story" },
    page: {
      ok: true,
      url: "https://www.reuters.com/world/story",
      title: "Breaking Story",
      publishedAt: "2026-11-12",
      author: "Jane Doe",
      text: "Article body text.",
      links: [{ title: "Data Appendix", url: "https://www.reuters.com/data/appendix?utm_campaign=abc" }]
    }
  };
  context.searchResults.push({
    ok: true,
    results: [{ id: "l1", type: "link", url: "https://www.reuters.com/world/story", title: "Breaking Story" }]
  });
  context.webReads.push(pageResult);
  const pageOut = renderToolResultForModel("get", pageResult, context);
  assert.ok(pageOut.includes('Page l1: "Breaking Story" (reuters.com; published 2026-11-12; by Jane Doe) — https://www.reuters.com/world/story'));
  assert.ok(pageOut.includes("(reuters.com/data/appendix)"));

  const threadContext = makeBaseContext({
    mediaAnalyses: [
      {
        ok: true,
        target: { contextId: "post:555", mediaType: "image", url: "https://pbs.twimg.com/media/Chart1.jpg" },
        analysis: "Bar chart showing 2026 growth."
      }
    ]
  });
  const threadResult = {
    ok: true,
    type: "post",
    thread: {
      url: "https://x.com/alice/status/555",
      root: {
        contextId: "post:555",
        statusId: "555",
        authorHandle: "alice",
        url: "https://x.com/alice/status/555",
        text: "See the full paper for details.",
        media: [{ type: "image", url: "https://pbs.twimg.com/media/Chart1.jpg" }],
        links: [{ url: "https://arxiv.org/abs/2611.00001?utm_source=x", displayUrl: "arxiv.org/abs/2611.00001" }]
      },
      posts: []
    }
  };
  threadResult.thread.posts.push(threadResult.thread.root);
  threadContext.deepThreads.push(threadResult);
  const threadOut = renderToolResultForModel("get", threadResult, threadContext);
  assert.ok(threadOut.includes("Bar chart showing 2026 growth."));
  assert.ok(threadOut.includes("Links in this thread:"));
  assert.ok(threadOut.includes("arxiv.org/abs/2611.00001"));

  const xFallbackOut = renderToolResultForModel("x_search", {
    ok: true,
    query: "rocket launch",
    source: "x_search_web_fallback",
    results: [
      {
        id: "p1",
        authorHandle: "nasa",
        text: "B".repeat(420),
        hasVideo: true,
        linkHosts: ["nasa.gov"],
        quotedAuthorHandle: "spacex"
      }
    ]
  }, context);
  assert.ok(xFallbackOut.includes("live X search was unavailable"));
  assert.ok(xFallbackOut.includes(`${"B".repeat(400)}…`));
  assert.ok(xFallbackOut.includes("[video] [links: nasa.gov] [quotes @spacex]"));
});

test("x_search defaults to Top, respects sort=latest, enforces backgroundSearchSource on fallback, and preserves fallback source", async () => {
  assert.deepEqual(X_SEARCH_TOOL.function.parameters.properties.sort.enum, ["top", "latest"]);
  assert.match(X_SEARCH_TOOL.function.description, /from:handle/);

  const originalFetch = globalThis.fetch;
  const originalSendMessage = globalThis.chrome.tabs.sendMessage;
  const scriptUrl = "https://abs.twimg.com/responsive-web/client-web/main.test.js";
  X_CLIENT_SCRIPT_CACHE.set(scriptUrl, "Bearer TEST_TOKEN_123");
  X_OPERATION_CACHE.set(`${scriptUrl}:SearchTimeline`, {
    queryId: "TEST_QID",
    features: {},
    fieldToggles: {}
  });

  const graphRequests = [];
  globalThis.chrome.tabs.sendMessage = async (_tabId, msg) => {
    if (msg?.type === "ASKLOCAL_GET_X_SESSION") {
      return { session: { ct0: "csrf123", scriptUrls: [scriptUrl], url: "https://x.com/home" } };
    }
    return {};
  };

  try {
    globalThis.fetch = async (url) => {
      graphRequests.push(String(url));
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify({
          data: {
            search_by_raw_query: {
              search_timeline: {
                timeline: {
                  instructions: [{
                    entries: [{
                      content: {
                        itemContent: {
                          tweet_results: {
                            result: {
                              rest_id: "1001",
                              core: { user_results: { result: { legacy: { screen_name: "alice", name: "Alice" } } } },
                              legacy: {
                                id_str: "1001",
                                full_text: "Hello world post",
                                created_at: "Wed Nov 12 10:00:00 +0000 2026",
                                favorite_count: 10
                              }
                            }
                          }
                        }
                      }
                    }]
                  }]
                }
              }
            }
          }
        })
      };
    };

    const ctx = makeBaseContext({ sourceTabId: 42 });
    const topRes = await xSearchTool({ query: "hello" }, ctx, {
      allowBackgroundSearch: true,
      backgroundSearchSource: "x"
    });
    assert.equal(topRes.ok, true);
    assert.equal(topRes.sort, "top");
    assert.ok(!topRes.url.includes("&f=live"));
    const topVars = JSON.parse(new URL(graphRequests[0]).searchParams.get("variables"));
    assert.equal(topVars.product, "Top");
    assert.equal(topVars.count, 12);

    const latestRes = await xSearchTool({ query: "hello", sort: "latest", max_results: 8 }, ctx, {
      allowBackgroundSearch: true,
      backgroundSearchSource: "x"
    });
    assert.equal(latestRes.ok, true);
    assert.equal(latestRes.sort, "latest");
    assert.ok(latestRes.url.includes("&f=live"));
    const latestVars = JSON.parse(new URL(graphRequests[1]).searchParams.get("variables"));
    assert.equal(latestVars.product, "Latest");
    assert.equal(latestVars.count, 16);

    // When X GraphQL fails and backgroundSearchSource is "x", must NOT fall back to web search
    let webFallbackCalled = false;
    globalThis.fetch = async () => {
      webFallbackCalled = true;
      return { ok: true, status: 200, text: async () => "" };
    };
    const noFallback = await collectXSearchInBackground("test query", 5, makeBaseContext(), {
      backgroundSearchSource: "x"
    });
    assert.equal(noFallback.ok, false);
    assert.equal(noFallback.source, "x_search");
    assert.equal(webFallbackCalled, false);

    // When backgroundSearchSource is "both", web fallback runs and xSearchTool preserves x_search_web_fallback
    WEB_SEARCH_CACHE.clear();
    const originalTabs = globalThis.chrome.tabs;
    const originalScripting = globalThis.chrome.scripting;
    globalThis.chrome.scripting = undefined;
    globalThis.chrome.tabs = { ...originalTabs, executeScript: undefined };
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => `
        <div class="result">
          <a href="https://x.com/alice/status/2002" class="result__a">Alice on X</a>
          <div class="result__snippet">Fallback snippet from web search</div>
        </div>
      `
    });
    const fallbackRes = await xSearchTool({ query: "fallback x test" }, makeBaseContext(), {
      allowBackgroundSearch: true,
      backgroundSearchSource: "both",
      webSearchEngines: ["duckduckgo"]
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.source, "x_search_web_fallback");
    assert.equal(fallbackRes.results[0].statusId, "2002");

    globalThis.chrome.tabs = originalTabs;
    globalThis.chrome.scripting = originalScripting;
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.chrome.tabs.sendMessage = originalSendMessage;
    X_CLIENT_SCRIPT_CACHE.delete(scriptUrl);
    X_OPERATION_CACHE.delete(`${scriptUrl}:SearchTimeline`);
    WEB_SEARCH_CACHE.clear();
  }
});

test("buildResponseSources skips failed reads and prioritizes opened pages/threads over unopened search hits", async () => {
  FAVICON_CACHE.set("opened.example", "");
  FAVICON_CACHE.set("thread.example", "");
  FAVICON_CACHE.set("x.com", "");
  FAVICON_CACHE.set("search1.example", "");
  FAVICON_CACHE.set("search2.example", "");

  const contextWithOpened = makeBaseContext({
    webReads: [
      { ok: false, target: { url: "https://failed.example/bad" }, page: { ok: false, url: "https://failed.example/bad" } },
      { ok: true, tool: "get", target: { url: "https://opened.example/good" }, page: { ok: true, url: "https://opened.example/good", title: "Opened Page" } }
    ],
    deepThreads: [
      { ok: false, target: { url: "https://x.com/bad/status/1" } },
      { ok: true, tool: "get", target: { url: "https://x.com/good/status/2" }, thread: { root: { text: "Good thread" } } }
    ],
    searchResults: [
      { ok: false, tool: "web_search", results: [{ url: "https://failed-search.example/x", title: "Failed" }] },
      { ok: true, tool: "web_search", results: [{ url: "https://search1.example/unopened", title: "Unopened Hit" }] }
    ]
  });

  const openedSources = await buildResponseSources(contextWithOpened);
  assert.deepEqual(openedSources.map((s) => s.url), [
    "https://opened.example/good",
    "https://x.com/good/status/2"
  ]);

  // When nothing was opened, keeps at most fallback search hits from ok searches
  const searchOnlyContext = makeBaseContext({
    searchResults: [
      { ok: false, tool: "web_search", results: [{ url: "https://failed-search.example/x", title: "Failed" }] },
      {
        ok: true,
        tool: "web_search",
        results: [
          { url: "https://search1.example/1", title: "One" },
          { url: "https://search2.example/2", title: "Two" }
        ]
      }
    ]
  });
  const fallbackSources = await buildResponseSources(searchOnlyContext);
  assert.deepEqual(fallbackSources.map((s) => s.url), [
    "https://search1.example/1",
    "https://search2.example/2"
  ]);
});
