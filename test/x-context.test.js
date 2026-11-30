import "./helpers/browser-stub.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { photoEntity, tweet, tweetDetail, user, videoEntity } from "./helpers/x-fixtures.js";
import {
  buildPostFromXSearchFallback,
  buildTweetDetailVariables,
  collectTweetsFromTweetDetail,
  collectTweetsFromXObject,
  normalizeXTweetResult
} from "../src/background/x/parse.js";
import {
  assembleXPostContext,
  collectProfileInBackground,
  extractXTopCursor
} from "../src/background/x/collect.js";
import {
  isNoteTweetExpandable,
  readArticle,
  readCommunityNote,
  readPoll,
  readQuotedPermalink
} from "../src/background/x/schema.js";
import {
  extractXGraphQLOperation,
  parseXGraphQLFetchResult
} from "../src/background/x/graphql-client.js";
import {
  buildConversation,
  pickVisibleNodes,
  renderConversation
} from "../src/background/prompt/thread.js";
import {
  mergeContextTweet,
  mergeXPostContextIntoAskContext
} from "../src/background/ask/context.js";
import {
  buildInspectableItems,
  buildInspectablePostItem,
  resolveInspectableMediaTarget,
  seedItemAliases
} from "../src/background/tools/inspectables.js";
import {
  cleanFallbackTweetText,
  collectVisibleThread,
  extractTweet,
  extractTweetFromQuotedContainer
} from "../src/content/tweet-extract.js";
import {
  cacheVisibleProfile,
  collectProfileContext,
  collectSearchArticles,
  collectThreadArticles
} from "../src/content/context-collectors.js";

function withDom(html, url, fn) {
  const dom = new JSDOM(html, { url });
  if (!("innerText" in dom.window.HTMLElement.prototype)) {
    Object.defineProperty(dom.window.HTMLElement.prototype, "innerText", {
      get() {
        return this.textContent ?? "";
      },
      configurable: true
    });
  }
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    HTMLElement: globalThis.HTMLElement
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  globalThis.HTMLElement = dom.window.HTMLElement;
  try {
    return fn(dom.window.document, dom.window);
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.location = prev.location;
    globalThis.HTMLElement = prev.HTMLElement;
  }
}

function mockVisibleRect(el, rect = { top: 10, left: 10, width: 200, height: 150, bottom: 160, right: 210 }) {
  el.getBoundingClientRect = () => rect;
}

// 1. Misattributed quote bug & quotes on root/replies/ancestors
test("selected post without a quote never steals a reply's or ancestor's quote, and quotes render under their own authors", () => {
  const alice = user("alice");
  const bob = user("bob");
  const carol = user("carol");
  const dave = user("dave");

  const quotedByParent = tweet({ author: dave, text: "parent's quoted source" });
  const quotedByReply = tweet({ author: carol, text: "reply's quoted source" });
  const parent = tweet({ author: alice, text: "Parent post", quoted: quotedByParent });
  const selected = tweet({
    author: bob,
    text: "Selected post with no quote",
    replyTo: { statusId: parent.rest_id, handle: "alice", conversationId: parent.rest_id }
  });
  const reply = tweet({
    author: alice,
    text: "Reply with its own quote",
    replyTo: { statusId: selected.rest_id, handle: "bob", conversationId: parent.rest_id },
    quoted: quotedByReply,
    likes: 20
  });

  const page = tweetDetail({ ancestors: [parent], focal: selected, replies: [reply] });
  const x = assembleXPostContext({ pages: [page], statusId: selected.rest_id });

  assert.equal(x.quoted, null);
  const conversation = buildConversation({ selected: x.root, quoted: x.quoted, thread: x });
  assert.equal(conversation.quotedBy.has(selected.rest_id), false);
  assert.equal(conversation.quotedBy.get(parent.rest_id)?.statusId, quotedByParent.rest_id);
  assert.equal(conversation.quotedBy.get(reply.rest_id)?.statusId, quotedByReply.rest_id);

  const rendered = renderConversation(conversation, { caps: { topLiked: 8, parents: 8, rootReplies: 8 } });
  const lines = rendered.split("\n");
  const selectedIdx = lines.findIndex((l) => l.includes("Selected post with no quote"));
  const replyIdx = lines.findIndex((l) => l.includes("Reply with its own quote"));
  assert.ok(selectedIdx >= 0 && replyIdx > selectedIdx);
  // Selected post has no `↳ quotes:` immediately under it before reply
  assert.equal(lines.slice(selectedIdx + 1, replyIdx).some((l) => l.includes("↳ quotes:")), false);
  // Reply and parent each have their own quote rendered under them
  assert.match(rendered, /parent's quoted source/);
  assert.match(rendered, /reply's quoted source/);
});

test("a tweet that is both a thread ancestor and quoted by selected is kept in the reply tree and rendered as a quote", () => {
  const alice = user("alice");
  const bob = user("bob");
  const root = tweet({ author: alice, text: "Original statement" });
  const selected = tweet({
    author: bob,
    text: "Look back at what they said",
    replyTo: { statusId: root.rest_id, handle: "alice", conversationId: root.rest_id },
    quoted: root
  });
  const page = tweetDetail({ ancestors: [root], focal: selected });
  const x = assembleXPostContext({ pages: [page], statusId: selected.rest_id });
  const conversation = buildConversation({ selected: x.root, quoted: x.quoted, thread: x });

  assert.ok(conversation.nodes.has(root.rest_id));
  assert.equal(conversation.quotedBy.get(selected.rest_id)?.statusId, root.rest_id);
  assert.equal(conversation.path.length, 2);
});

test("opening a repost focal URL resolves the original tweet and its quote", () => {
  const alice = user("alice");
  const bob = user("bob");
  const carol = user("carol");
  const quoted = tweet({ author: carol, text: "quoted inside original" });
  const original = tweet({ author: alice, text: "original text", quoted });
  const repost = tweet({ author: bob, text: "RT @alice: original text", reposted: original });

  const page = tweetDetail({ focal: repost });
  const x = assembleXPostContext({ pages: [page], statusId: repost.rest_id });
  assert.equal(x.ok, true);
  assert.equal(x.root.statusId, original.rest_id);
  assert.equal(x.root.repostedBy, "bob");
  assert.equal(x.quoted?.statusId, quoted.rest_id);
});

// 2. Captionless media / quote post merge & DOM fallback
test("mergeContextTweet lets authoritative empty fresh.text override DOM fallback and clears textTruncated on note tweets", () => {
  const dom = {
    statusId: "1",
    authorHandle: "alice",
    text: "Ask Grok junk fallback",
    textTruncated: false
  };
  const apiEmpty = { statusId: "1", authorHandle: "alice", text: "", textTruncated: false };
  const mergedEmpty = mergeContextTweet(dom, apiEmpty);
  assert.equal(mergedEmpty.text, "");
  assert.equal(mergedEmpty.textTruncated, false);

  const domTruncated = { statusId: "1", authorHandle: "alice", text: "Short DOM...", textTruncated: true };
  const apiUndefined = { statusId: "1", authorHandle: "alice" };
  const mergedKeep = mergeContextTweet(domTruncated, apiUndefined);
  assert.equal(mergedKeep.text, "Short DOM...");
  assert.equal(mergedKeep.textTruncated, true);

  const apiExpanded = { statusId: "1", text: "Short DOM... and the rest of the text from API", textTruncated: false };
  const mergedExpanded = mergeContextTweet(domTruncated, apiExpanded);
  assert.equal(mergedExpanded.textTruncated, false);

  const apiNote = { statusId: "1", text: "Full", hasNoteTweet: true, textTruncated: true };
  const mergedNote = mergeContextTweet(domTruncated, apiNote);
  assert.equal(mergedNote.textTruncated, false);
});

test("extractTweet avoids fallback text on captionless quote/media posts, detects quoted video, and filters Discover more", () => {
  const html = `
    <main>
      <article id="focal">
        <div data-testid="User-Name">Alice\n@alice</div>
        <a href="/alice/status/100"><time datetime="2025-10-01T12:00:00Z">1h</time></a>
        <div role="link">
          <div data-testid="User-Name">Bob\n@bob</div>
          <div data-testid="tweetText">Quoted post text</div>
          <a href="/bob/status/99"><time datetime="2025-10-01T11:00:00Z">2h</time></a>
          <video poster="https://pbs.twimg.com/ext_tw_video_thumb/555123/pu/img/thumb.jpg" src="https://video.twimg.com/ext_tw_video/555123/pu/vid/640x360/v.mp4"></video>
        </div>
        <div role="group" aria-label="5 likes">5</div>
      </article>
      <article id="media-reply">
        <div data-testid="User-Name">Carol\n@carol</div>
        <a href="/carol/status/101"><time datetime="2025-10-01T12:05:00Z">55m</time></a>
        <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/AbCdEf.jpg" alt="diagram" /></div>
      </article>
      <div><span>Discover more</span></div>
      <article id="discover-post">
        <div data-testid="User-Name">Spam\n@spam</div>
        <div data-testid="tweetText">Unrelated recommended post</div>
        <a href="/spam/status/999"><time datetime="2025-10-01T10:00:00Z">3h</time></a>
      </article>
    </main>
  `;
  withDom(html, "https://x.com/alice/status/100", (doc) => {
    const focal = doc.getElementById("focal");
    const mediaReply = doc.getElementById("media-reply");
    const discover = doc.getElementById("discover-post");
    mockVisibleRect(focal, { top: 100, left: 0, width: 600, height: 200, bottom: 300, right: 600 });
    mockVisibleRect(mediaReply, { top: 310, left: 0, width: 600, height: 200, bottom: 510, right: 600 });
    mockVisibleRect(discover, { top: 600, left: 0, width: 600, height: 200, bottom: 800, right: 600 });
    const heading = doc.querySelector("span");
    mockVisibleRect(heading, { top: 550, left: 0, width: 600, height: 30, bottom: 580, right: 600 });

    const img = mediaReply.querySelector("img");
    mockVisibleRect(img, { top: 350, left: 20, width: 200, height: 200, bottom: 550, right: 220 });
    const quotedVideo = focal.querySelector("video");
    mockVisibleRect(quotedVideo, { top: 150, left: 20, width: 200, height: 150, bottom: 300, right: 220 });

    const focalTweet = extractTweet(focal);
    assert.equal(focalTweet.text, "");
    assert.equal(focalTweet.authorHandle, "alice");

    const quoted = extractTweetFromQuotedContainer(focal.querySelector('div[role="link"]'));
    assert.equal(quoted.authorHandle, "bob");
    assert.equal(quoted.media.length, 1);
    assert.equal(quoted.media[0].mediaType, "video");
    assert.equal(quoted.media[0].mediaId, "555123");

    const visible = collectVisibleThread(focal);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].statusId, "101");
    assert.equal(visible[0].media.length, 1);

    // Fallback text excludes User-Name, socialContext, card, role=group, time
    const plainArticle = doc.createElement("article");
    plainArticle.innerHTML = `
      <div data-testid="socialContext">Alice reposted</div>
      <div data-testid="User-Name">Alice\n@alice</div>
      <div>Actual fallback body line</div>
      <div data-testid="card.wrapper">Card title</div>
      <time>12:00 PM</time>
      <div role="group">10</div>
    `;
    assert.equal(cleanFallbackTweetText(plainArticle), "Actual fallback body line");
  });
});

// 3. Community Notes, X Articles, Polls, Repost attribution, Note Tweet is_expandable, Card description
test("schema, parse, and thread rendering handle Community Notes, Articles, Polls, Note Tweets, Cards, and repost attribution", () => {
  const alice = user("alice");
  const bob = user("bob");
  const carol = user("carol");

  const quoted = tweet({ author: carol, text: "quoted source" });
  const rawTweet = tweet({
    author: alice,
    text: "Check https://t.co/article and https://t.co/qlink",
    quoted,
    quotedPermalink: { url: "https://t.co/qlink", expanded: `https://x.com/carol/status/${quoted.rest_id}` },
    urls: [
      { url: "https://t.co/article", expanded_url: "https://example.com/post", display_url: "example.com/post" },
      { url: "https://t.co/qlink", expanded_url: `https://x.com/carol/status/${quoted.rest_id}`, display_url: "x.com/carol/..." }
    ],
    birdwatchPivot: {
      title: "Readers added context",
      subtitle: {
        text: "This claim omits the 2024 baseline.",
        entities: [{ ref: { url: { url: "https://example.org/fact" } } }]
      }
    },
    article: {
      title: "Deep Dive on Memory",
      preview_text: "Preview summary",
      content_state: { blocks: [{ text: "First paragraph." }, { text: "Second paragraph." }] }
    },
    card: [
      { key: "card_url", value: { string_value: "https://t.co/article" } },
      { key: "title", value: { string_value: "Example Post Title" } },
      { key: "description", value: { string_value: "Concise card summary" } },
      { key: "choice1_label", value: { string_value: "Yes" } },
      { key: "choice1_count", value: { string_value: "620" } },
      { key: "choice2_label", value: { string_value: "No" } },
      { key: "choice2_count", value: { string_value: "380" } },
      { key: "counts_are_final", value: { boolean_value: true } },
      { key: "end_datetime_utc", value: { string_value: "2025-10-02T12:00:00Z" } }
    ]
  });

  assert.equal(readQuotedPermalink(rawTweet), "https://t.co/qlink");
  assert.deepEqual(readCommunityNote(rawTweet), {
    title: "Readers added context",
    text: "This claim omits the 2024 baseline.",
    links: ["https://example.org/fact"]
  });
  assert.deepEqual(readArticle(rawTweet), {
    title: "Deep Dive on Memory",
    text: "First paragraph.\n\nSecond paragraph.",
    previewText: "Preview summary"
  });
  assert.deepEqual(readPoll(rawTweet), {
    choices: [{ label: "Yes", count: 620 }, { label: "No", count: 380 }],
    final: true,
    endsAt: "2025-10-02T12:00:00Z"
  });

  const expandableTweet = tweet({ author: bob, text: "Cut off note...", isExpandable: true });
  assert.equal(isNoteTweetExpandable(expandableTweet), true);
  const expandableNormalized = normalizeXTweetResult(expandableTweet);
  assert.equal(expandableNormalized.textTruncated, true);

  const repost = tweet({ author: bob, text: "RT @alice: ...", reposted: rawTweet });
  const normalized = normalizeXTweetResult(repost);
  assert.equal(normalized.repostedBy, "bob");
  assert.equal(normalized.quotedAuthorHandle, "carol");
  assert.equal(normalized.card.url, "https://example.com/post");
  assert.equal(normalized.card.description, "Concise card summary");
  // Quote permalink stripped from text and omitted from links
  assert.doesNotMatch(normalized.text, /t\.co\/qlink/);
  assert.equal(normalized.links.some((l) => l.url.includes("qlink")), false);
  assert.equal(normalized.links.some((l) => l.url === "https://example.com/post"), true);

  const conversation = buildConversation({ selected: normalized, quoted: normalizeXTweetResult(quoted), thread: { root: normalized, rootStatusId: normalized.statusId, posts: [normalized] } });
  const rendered = renderConversation(conversation, { caps: { topLiked: 5, parents: 5, rootReplies: 5 } });
  assert.match(rendered, /reposted by @bob/);
  assert.match(rendered, /↳ Community Note: Readers added context — This claim omits the 2024 baseline\./);
  assert.match(rendered, /↳ X Article: "Deep Dive on Memory" — First paragraph\./);
  assert.match(rendered, /↳ Poll \(final\): Yes \(62%, 620 votes\), No \(38%, 380 votes\)/);
  assert.match(rendered, /\[link card: Example Post Title — Concise card summary https:\/\/example\.com\/post\]/);
});

// 4. Author self-thread prioritization
test("assembleXPostContext and pickVisibleNodes prioritize author self-threads over higher-liked replies", () => {
  const alice = user("alice");
  const meme = user("memer");
  const root = tweet({ author: alice, text: "1/ Main claim" });
  const self2 = tweet({
    author: alice,
    text: "2/ Important correction",
    replyTo: { statusId: root.rest_id, handle: "alice", conversationId: root.rest_id },
    likes: 5
  });
  const self3 = tweet({
    author: alice,
    text: "3/ Sources",
    replyTo: { statusId: self2.rest_id, handle: "alice", conversationId: root.rest_id },
    likes: 2
  });
  const viral1 = tweet({
    author: meme,
    text: "ratio lol",
    replyTo: { statusId: root.rest_id, handle: "alice", conversationId: root.rest_id },
    likes: 50000
  });
  const viral2 = tweet({
    author: meme,
    text: "first",
    replyTo: { statusId: root.rest_id, handle: "alice", conversationId: root.rest_id },
    likes: 40000
  });

  const page = tweetDetail({ focal: root, replies: [viral1, viral2, self2, self3] });
  const x = assembleXPostContext({ pages: [page], statusId: root.rest_id, limits: { maxReplies: 2, maxRankedReplies: 0 } });
  const ids = x.topLikedReplies.map((t) => t.statusId);
  assert.deepEqual(ids, [self2.rest_id, self3.rest_id]);

  // Also test pickVisibleNodes when all replies are present in the tree
  const full = assembleXPostContext({ pages: [page], statusId: root.rest_id, limits: { maxReplies: 10, maxRankedReplies: 0 } });
  const conversation = buildConversation({ selected: full.root, thread: full });
  const { keep } = pickVisibleNodes(conversation, { topLiked: 2, ranked: 0, parents: 4, rootReplies: 4 });
  const keptTexts = [...keep].map((n) => n.tweet.text);
  assert.ok(keptTexts.includes("2/ Important correction"));
  assert.ok(keptTexts.includes("3/ Sources"));
});

// 5. Disconnected deep-thread root stays rooted in tree + Top cursor
test("buildConversation anchors disconnected deep-thread root instead of dumping root and rootReplies to orphans", () => {
  const alice = user("alice");
  const bob = user("bob");
  const carol = user("carol");
  const root = tweet({ author: alice, text: "Thread root 100" });
  // Intermediate reply 101 is missing from loaded tweets
  const selected = tweet({
    author: bob,
    text: "Deep reply 102",
    replyTo: { statusId: "missing-101", handle: "alice", conversationId: root.rest_id }
  });
  const rootReply = tweet({
    author: carol,
    text: "Direct reply to root",
    replyTo: { statusId: root.rest_id, handle: "alice", conversationId: root.rest_id },
    likes: 10
  });

  const focalPage = tweetDetail({ focal: selected });
  const rootPage = tweetDetail({ focal: root, replies: [rootReply] });
  const x = assembleXPostContext({ pages: [focalPage], rootPage, statusId: selected.rest_id });
  const conversation = buildConversation({ selected: x.root, thread: x });

  assert.equal(conversation.primaryTop?.key, root.rest_id);
  assert.equal(conversation.orphans.length, 0);
  const rendered = renderConversation(conversation, { caps: { topLiked: 5, parents: 5, rootReplies: 5 } });
  assert.match(rendered, /Thread root 100/);
  assert.match(rendered, /Direct reply to root/);
  assert.match(rendered, /earlier post\(s\) in the reply chain were not loaded/);
});

test("extractXTopCursor finds Top cursor in TweetDetail", () => {
  const data = {
    data: {
      threaded_conversation_with_injections_v2: {
        instructions: [
          {
            entries: [
              { entryId: "cursor-top-123", content: { cursorType: "Top", value: "TOP_VAL" } },
              { entryId: "cursor-bottom-456", content: { cursorType: "Bottom", value: "BOT_VAL" } }
            ]
          }
        ]
      }
    }
  };
  assert.equal(extractXTopCursor(data), "TOP_VAL");
});

// 6. Promoted ad filtering, no quote flattening in x_search, /i/ status fallback
test("promoted ads are filtered in TweetDetail and collectTweetsFromXObject, quotes stay nested, and /i/ status produces empty authorHandle", () => {
  assert.equal(buildTweetDetailVariables("123").includePromotedContent, false);

  const alice = user("alice");
  const bob = user("bob");
  const adAuthor = user("adcorp");
  const focal = tweet({ author: alice, text: "Focal post" });
  const adTweet = tweet({ author: adAuthor, text: "Buy widget now" });
  const reply = tweet({
    author: bob,
    text: "Real reply",
    replyTo: { statusId: focal.rest_id, handle: "alice", conversationId: focal.rest_id }
  });
  const detail = tweetDetail({ focal, replies: [reply] });
  detail.data.threaded_conversation_with_injections_v2.instructions[0].entries.push(
    { entryId: "promoted-tweet-999", content: { itemContent: { tweet_results: { result: adTweet } } } },
    { entryId: "conversationthread-888", content: { itemContent: { promotedMetadata: { impressionId: "x" }, tweet_results: { result: adTweet } } } }
  );
  const detailTweets = collectTweetsFromTweetDetail(detail, { focalStatusId: focal.rest_id });
  assert.equal(detailTweets.some((t) => t.authorHandle === "adcorp"), false);
  assert.equal(detailTweets.some((t) => t.authorHandle === "bob"), true);

  const quoted = tweet({ author: bob, text: "Nested quoted post" });
  const outer = tweet({ author: alice, text: "Outer search hit", quoted });
  const searchData = {
    items: [
      { promotedMetadata: { impressionId: "ad" }, tweet_results: { result: adTweet } },
      { tweet_results: { result: outer } }
    ]
  };
  const searchPosts = collectTweetsFromXObject(searchData);
  assert.equal(searchPosts.length, 1);
  assert.equal(searchPosts[0].authorHandle, "alice");
  assert.equal(searchPosts[0].quotedAuthorHandle, "bob");
  assert.equal(searchPosts[0].quotedText, "Nested quoted post");

  assert.equal(buildPostFromXSearchFallback({ url: "https://x.com/i/web/status/12345", title: "Post" }).authorHandle, "");
  assert.equal(buildPostFromXSearchFallback({ url: "https://x.com/i/status/12345", title: "Post" }).authorHandle, "");
  assert.equal(buildPostFromXSearchFallback({ url: "https://x.com/alice/status/12345", title: "Post" }).authorHandle, "alice");
});

// 7. GraphQL client operation extraction & HTTP-200 error handling
test("extractXGraphQLOperation handles non-e exports, braces inside strings, and does not bleed into later modules", () => {
  const script = [
    '100:(e,t,n)=>{e.exports={queryId:"q111",operationName:"FirstOp",metadata:{featureSwitches:["feat_one"],fieldToggles:["tog_one"]}}},',
    '200:(r,t,n)=>{t.exports={queryId:"q222",operationName:"SearchTimeline",note:"}fake{",metadata:{featureSwitches:["feat_two"],fieldToggles:["tog_two"]}}},',
    '300:(a,b,c)=>{a.exports={queryId:"q333",operationName:"LaterOp",metadata:{featureSwitches:["feat_three"],fieldToggles:["tog_three"]}}}'
  ].join("");

  const searchOp = extractXGraphQLOperation(script, "SearchTimeline");
  assert.equal(searchOp.queryId, "q222");
  assert.deepEqual(searchOp.features, { feat_two: true });
  assert.deepEqual(searchOp.fieldToggles, { tog_two: true });

  const firstOp = extractXGraphQLOperation(script, "FirstOp");
  assert.equal(firstOp.queryId, "q111");
  assert.deepEqual(firstOp.features, { feat_one: true });
  assert.deepEqual(firstOp.fieldToggles, { tog_one: true });

  const http200Err = parseXGraphQLFetchResult({
    ok: true,
    status: 200,
    text: JSON.stringify({ errors: [{ message: "Authorization denied" }], data: {} }),
    source: "background_fetch"
  });
  assert.equal(http200Err.ok, false);

  const http200Partial = parseXGraphQLFetchResult({
    ok: true,
    status: 200,
    text: JSON.stringify({ errors: [{ message: "minor warning" }], data: { user: { result: {} } } }),
    source: "background_fetch"
  });
  assert.equal(http200Partial.ok, true);
});

// 8. buildInspectableItems ordering, indicators, media alias fallback, and profile collection
test("buildInspectableItems preserves merged currentTweet videoSubtitles, indicators, and earlier-turn pN media refs", () => {
  const subtitleGroup = { source: "Video subtitles", language: "en", cues: [{ index: 1, text: "hello world" }] };
  const domTweet = {
    contextId: "post:10",
    statusId: "10",
    authorHandle: "alice",
    text: "watch",
    videoSubtitles: [subtitleGroup],
    media: [{ id: "media:post:10:video:1", mediaType: "video", posterUrl: "https://pbs.twimg.com/thumb.jpg", videoSubtitles: [subtitleGroup] }],
    links: [{ url: "https://docs.example.com/a", displayUrl: "docs.example.com/a" }],
    quotedAuthorHandle: "carol",
    quotedStatusId: "9"
  };
  const apiPost = {
    contextId: "post:10",
    statusId: "10",
    authorHandle: "",
    text: "watch",
    videoSubtitles: [],
    media: [{ id: "media:post:10:video:1", mediaType: "video", posterUrl: "https://pbs.twimg.com/thumb.jpg", srcUrl: "https://video.twimg.com/v.mp4" }]
  };
  const xContext = { ok: true, root: apiPost, posts: [apiPost] };
  const context = { currentTweet: domTweet, xPostContext: xContext, visibleThread: [] };
  mergeXPostContextIntoAskContext(context, xContext, { includeCurrentTweet: true, includeQuotedTweet: true, includeVisibleThread: false });

  const items = buildInspectableItems(context);
  assert.equal(items.posts[0].authorHandle, "alice");
  assert.equal(items.media[0].videoSubtitles.length, 1);
  assert.equal(items.media[0].srcUrl, "https://video.twimg.com/v.mp4");

  const postItem = buildInspectablePostItem(domTweet, "x_search", 0);
  assert.equal(postItem.hasVideo, true);
  assert.equal(postItem.hasImage, false);
  assert.deepEqual(postItem.linkHosts, ["docs.example.com"]);
  assert.equal(postItem.quotedAuthorHandle, "carol");
  assert.equal(postItem.quotedStatusId, "9");

  // Resolve pN from an earlier turn to mN in itemRefs
  const followContext = {};
  seedItemAliases(followContext, {
    refs: {
      p3: { k: "p:post:555", statusId: "555", url: "https://x.com/alice/status/555", handle: "alice" },
      m2: {
        k: "m:media:post:555:image:1",
        type: "image",
        url: "https://pbs.twimg.com/media/Xyz.jpg",
        imageUrl: "https://pbs.twimg.com/media/Xyz.jpg",
        statusId: "555",
        contextId: "post:555",
        handle: "alice"
      }
    }
  });
  const resolved = resolveInspectableMediaTarget({ id: "p3" }, followContext, "image");
  assert.equal(resolved?.id, "m2");
  assert.equal(resolved?.statusId, "555");
});

test("collectProfileInBackground never scrapes x.com HTML when sourceTabId is absent, and context-collectors filters reserved routes & reposts", async () => {
  const noTab = await collectProfileInBackground("alice", 5, {});
  assert.equal(noTab.recentPosts.length, 0);
  assert.ok(noTab.error);

  withDom(`
    <div data-testid="UserName">Alice\n@alice</div>
    <div data-testid="UserDescription">Bio here</div>
    <article>
      <div data-testid="User-Name">Alice\n@alice</div>
      <div data-testid="tweetText">My original post</div>
      <a href="/alice/status/1"><time datetime="2025-10-01T12:00:00Z">1h</time></a>
    </article>
    <article>
      <div data-testid="socialContext">Alice reposted</div>
      <div data-testid="User-Name">Bob\n@bob</div>
      <div data-testid="tweetText">Bob's post reposted by Alice</div>
      <a href="/bob/status/2"><time datetime="2025-10-01T11:00:00Z">2h</time></a>
    </article>
  `, "https://x.com/alice", () => {
    const profile = collectProfileContext(5);
    assert.equal(profile.handle, "alice");
    assert.equal(profile.displayName, "Alice");
    assert.deepEqual(profile.recentPosts, ["My original post"]);
  });

  withDom(`
    <div data-testid="UserName">Home</div>
    <article>
      <div data-testid="User-Name">Alice\n@alice</div>
      <div data-testid="tweetText">Timeline post</div>
      <a href="/alice/status/1"><time datetime="2025-10-01T12:00:00Z">1h</time></a>
    </article>
  `, "https://x.com/home", () => {
    const reserved = collectProfileContext(5);
    assert.equal(reserved.handle, "");
    assert.deepEqual(reserved.recentPosts, []);
    // Search & thread collectors still include media-only posts
    assert.equal(collectSearchArticles().length, 1);
    assert.equal(collectThreadArticles("1").length, 1);
    // cacheVisibleProfile exits cleanly without sending message on /home
    cacheVisibleProfile();
  });
});
