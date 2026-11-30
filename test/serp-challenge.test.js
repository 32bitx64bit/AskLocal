import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bravePowModal,
  braveSliderChallenge,
  cloudflareInterstitial,
  loadSerp,
  makeDom
} from "./helpers/dom-stub.js";

function setup(html) {
  const { window } = makeDom(html);
  const serp = loadSerp(window);
  return { window, serp, doc: window.document };
}

test("Brave's full-page slider check is a puzzle that needs a person", () => {
  const { serp, doc } = setup(braveSliderChallenge());
  doc.title = "Captcha - Brave Search";
  const info = serp.inspectChallenge(doc);
  assert.equal(info.detected, true);
  assert.equal(info.requiresHuman, true);
  // The page says "Verifying" but nothing is computing: it must not be read as
  // auto-solving, or the search waits out its whole timeout for nothing.
  assert.equal(info.autoSolving, false);
  assert.equal(info.clickable, false);
  const attempt = serp.tryPassChallenge(doc);
  assert.equal(attempt.requiresHuman, true);
  assert.equal(attempt.clicked, false);
});

test("a click never fires on the slider check", () => {
  const { serp, doc } = setup(braveSliderChallenge());
  doc.title = "Captcha - Brave Search";
  let clicks = 0;
  const button = doc.querySelector(".captcha-slider-button");
  button.addEventListener("click", () => { clicks += 1; });
  serp.tryPassChallenge(doc);
  assert.equal(clicks, 0);
  // A recorded click would make the retry report cooldown; it must not.
  const retry = serp.tryPassChallenge(doc);
  assert.equal(retry.clicked, false);
  assert.equal(retry.autoSolving, false);
});

test("Brave's proof-of-work dialog is clicked even while its button is disabled", () => {
  const { serp, doc } = setup(bravePowModal({ disabled: true }));
  const info = serp.inspectChallenge(doc);
  assert.equal(info.detected, true);
  // Disabled-until-ready must not look like already-solving.
  assert.equal(info.autoSolving, false);
  assert.equal(info.clickable, true);
  assert.equal(info.kind, "pow");

  let clicks = 0;
  const button = doc.querySelector("button[name='captcha-button']");
  button.addEventListener("click", () => { clicks += 1; });
  const attempt = serp.tryPassChallenge(doc);
  assert.equal(attempt.clicked, true);
  assert.equal(attempt.clickable, true);
  assert.equal(attempt.autoSolving, true);
  assert.equal(clicks, 1, "exactly one click, not a double fire");
});

test("the click lifts the disabled gate and the page keeps control", () => {
  const { serp, doc } = setup(bravePowModal({ disabled: true }));
  const button = doc.querySelector("button[name='captcha-button']");
  const seen = [];
  button.addEventListener("click", () => { seen.push(`disabled=${button.disabled}`); });
  serp.tryPassChallenge(doc);
  // The handler ran with the gate lifted, so Brave's own logic (re)disabling the
  // control afterwards is never fought.
  assert.deepEqual(seen, ["disabled=false"]);
});

test("a disabled button after our click reads as solving, so it is not re-clicked", () => {
  const { serp, doc } = setup(bravePowModal({ disabled: true }));
  const button = doc.querySelector("button[name='captcha-button']");
  serp.tryPassChallenge(doc);
  const again = serp.tryPassChallenge(doc);
  assert.equal(again.clicked, false, "cooldown prevents a second click");
  assert.equal(again.autoSolving, true);
  const solving = serp.inspectChallenge(doc);
  assert.equal(solving.autoSolving, true);
  assert.equal(solving.clickable, false);
  assert.equal(button.disabled, true);
});

test("a challenge hidden in a shadow root is still detected and clicked", () => {
  const { window, refresh } = makeDom(`<main><div class="snippet"><a href="https://example.com/x">Example</a></div></main>`);
  const serp = loadSerp(window);
  const doc = window.document;
  const host = doc.createElement("brave-pow-check");
  doc.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `<dialog open><button name="captcha-button">I'm not a robot</button></dialog>`;
  refresh();
  const info = serp.inspectChallenge(doc);
  assert.equal(info.detected, true, "modal found through the shadow boundary");
  assert.equal(info.kind, "pow");

  let clicks = 0;
  const button = shadow.querySelector("button[name='captcha-button']");
  button.addEventListener("click", () => { clicks += 1; });
  const attempt = serp.tryPassChallenge(doc);
  assert.equal(attempt.clicked, true);
  assert.equal(clicks, 1);
  assert.ok(window.__asklocalSerpClicks instanceof window.WeakMap);
});

test("a challenge announced only inside shadow text is detected", () => {
  const { window } = makeDom(`<main></main>`);
  const serp = loadSerp(window);
  const doc = window.document;
  const host = doc.createElement("check-widget");
  doc.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `<div class="notice">Are you a human? Please complete the security check</div>`;
  const info = serp.inspectChallenge(doc);
  assert.equal(info.detected, true);
  assert.equal(info.requiresHuman, false);
});

test("an interstitial that computes on its own is waited on, not clicked", () => {
  const { serp, doc } = setup(cloudflareInterstitial());
  const info = serp.inspectChallenge(doc);
  assert.equal(info.detected, true);
  assert.equal(info.autoSolving, true);
  assert.equal(info.clickable, false);
  const attempt = serp.tryPassChallenge(doc);
  assert.equal(attempt.clicked, false);
  assert.equal(attempt.autoSolving, true);
});

test("a page that merely contains the word verifying is not a challenge", () => {
  const { serp, doc } = setup(`
    <h1>Verifying your configuration</h1>
    <p>${"Word ".repeat(300)}</p>
    <a href="https://example.com/1">One</a><a href="https://example.com/2">Two</a>
    <a href="https://example.com/3">Three</a><a href="https://example.com/4">Four</a>
    <a href="https://example.com/5">Five</a><a href="https://example.com/6">Six</a>
    <a href="https://example.com/7">Seven</a><a href="https://example.com/8">Eight</a>
    <a href="https://example.com/9">Nine</a><a href="https://example.com/10">Ten</a>
    <a href="https://example.com/11">Eleven</a><a href="https://example.com/12">Twelve</a>
    <a href="https://example.com/13">Thirteen</a><a href="https://example.com/14">Fourteen</a>
    <a href="https://example.com/15">Fifteen</a><a href="https://example.com/16">Sixteen</a>`);
  const info = serp.inspectChallenge(doc);
  assert.equal(info.detected, false);
  assert.equal(info.autoSolving, false);
});

test("a thin verification prompt with a verify button is clicked once", () => {
  const { serp, doc } = setup(`
    <h1>Verifying you're not a bot</h1>
    <p>Quick check before you continue.</p>
    <button type="button">Verify you are human</button>
    <a href="/">Home</a>`);
  const info = serp.inspectChallenge(doc);
  assert.equal(info.detected, true);
  assert.equal(info.autoSolving, false);
  assert.equal(info.clickable, true);
  let clicks = 0;
  const button = doc.querySelector("button");
  button.addEventListener("click", () => { clicks += 1; });
  const attempt = serp.tryPassChallenge(doc);
  assert.equal(attempt.clicked, true);
  assert.equal(clicks, 1);
});

test("the click carries pointer and mouse events with coordinates", () => {
  const { serp, doc } = setup(bravePowModal());
  const button = doc.querySelector("button[name='captcha-button']");
  const seen = [];
  for (const type of ["pointerover", "pointerenter", "mouseover", "pointerdown", "mousedown", "mouseup", "pointerup", "click"]) {
    button.addEventListener(type, (event) => {
      seen.push({ type, composed: event.composed, x: event.clientX, y: event.clientY });
    });
  }
  serp.tryPassChallenge(doc);
  assert.deepEqual(seen.map((e) => e.type), ["pointerover", "pointerenter", "mouseover", "pointerdown", "mousedown", "mouseup", "pointerup", "click"]);
  for (const entry of seen) {
    assert.equal(entry.composed, true, `${entry.type} must be composed to cross a shadow boundary`);
  }
  // The mousedown/mouseup/pointer stream lands on the control; the final click
  // carries no coordinates, which is exactly what a real click() does.
  for (const entry of seen.slice(0, 7)) {
    assert.ok(entry.x > 0 && entry.y > 0, `${entry.type} must carry the control's coordinates`);
  }
});

test("a hidden or zero-size control is never clicked", () => {
  const { serp, doc } = setup(`
    <h1>I'm not a robot check</h1>
    <button type="button" style="display:none">Verify you are human</button>
    <button type="button" style="visibility:hidden">Verify you are human</button>
    <a href="/">Home</a>`);
  let clicks = 0;
  for (const button of doc.querySelectorAll("button")) {
    button.addEventListener("click", () => { clicks += 1; });
  }
  const info = serp.inspectChallenge(doc);
  assert.equal(info.clickable, false);
  serp.tryPassChallenge(doc);
  assert.equal(clicks, 0);
});

test("SERP titles containing challenge words do not trigger false-positive bot checks", () => {
  for (const title of [
    "proof of work - Brave Search",
    "just a moment at DuckDuckGo",
    "unusual traffic - Google Search",
    "bot detection - Startpage",
    "I'm not a robot - Bing",
    "bot check — DuckDuckGo"
  ]) {
    const { serp, doc } = setup(`
      <div class="snippet" data-pos="1">
        <a class="title" href="https://example.com/article">Understanding Proof of Work</a>
        <div class="snippet-description">A normal search result snippet describing consensus protocols.</div>
      </div>
    `);
    doc.title = title;
    const info = serp.inspectChallenge(doc);
    assert.equal(info.detected, false, `must not trigger on title "${title}"`);
  }
});

test("tryPassChallenge never uses fallback click on thinPage+strongText without widget/modal/urlHint", () => {
  const { serp, doc } = setup(`
    <h1>Unusual traffic on the highway</h1>
    <button type="button" id="unrelated">Search Settings</button>
    <a href="https://example.com/1">Result</a>
  `);
  let clicks = 0;
  doc.querySelector("#unrelated").addEventListener("click", () => { clicks += 1; });
  const info = serp.inspectChallenge(doc);
  assert.equal(info.detected, true);
  assert.equal(info.clickable, false);
  const attempt = serp.tryPassChallenge(doc);
  assert.equal(attempt.clicked, false);
  assert.equal(clicks, 0);
});

test("extract keeps news-card/top-stories/knowledge and layout-with-sidebar containers", () => {
  const { serp, doc } = setup(`
    <div class="layout-with-sidebar">
      <div class="page-header">
        <div class="news-card">
          <a href="https://news.example.com/story-1">Breaking Climate Accord Reached</a>
          <p>Delegates finalized the agreement after overnight negotiations in Geneva.</p>
        </div>
        <div class="top-stories">
          <div class="item">
            <a href="https://science.example.org/nasa-mission">NASA</a>
            <p>Space agency announces lunar rover timeline for the upcoming launch window.</p>
          </div>
        </div>
        <div class="knowledge">
          <div class="card">
            <a href="https://www.bbc.com/news/world">BBC</a>
            <p>International public broadcaster coverage and live world news updates.</p>
          </div>
        </div>
      </div>
    </div>
    <footer class="site-footer"><a href="https://spam.example.com/privacy">Privacy</a></footer>
  `);
  const results = serp.extract(doc, { originHosts: ["brave.com"], maxResults: 10 });
  const urls = results.map((r) => r.url);
  assert.ok(urls.includes("https://news.example.com/story-1"));
  assert.ok(urls.includes("https://science.example.org/nasa-mission"));
  assert.ok(urls.includes("https://www.bbc.com/news/world"));
  assert.ok(!urls.includes("https://spam.example.com/privacy"));
  const nasa = results.find((r) => r.url === "https://science.example.org/nasa-mission");
  assert.equal(nasa.title, "NASA");
});

test("extract prefers hints.title anchor over longer sitelink anchor and preserves hinted title", () => {
  const { serp, doc } = setup(`
    <div class="MjjYud">
      <a href="https://docs.example.org/guide"><h3>Official Guide › v2</h3></a>
      <div class="VwiC3b">Complete documentation and API reference for building applications cleanly.</div>
      <a href="https://docs.example.org/long-sitelink">Explore Our Entire Historical Archive and Frequently Asked Questions</a>
    </div>
  `);
  const results = serp.extract(doc, {
    originHosts: ["google.com"],
    hints: { container: "div.MjjYud", title: "h3", snippet: "div.VwiC3b" }
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].url, "https://docs.example.org/guide");
  assert.equal(results[0].title, "Official Guide › v2");
});

test("extract handles domain breadcrumbs without discarding headline and allows non-SERP Google/Yahoo/Microsoft hosts", () => {
  const { serp, doc } = setup(`
    <div class="result">
      <a href="https://site.com/news/headline">site.com › news › Major Policy Announcement</a>
      <p>Official summary of the policy announcement released earlier today.</p>
    </div>
    <div class="result">
      <a href="https://blog.google/technology/ai/update/">Google AI Blog Update</a>
      <p>Research notes and model benchmarks published on the official Google blog.</p>
    </div>
    <div class="result">
      <a href="https://scholar.google.com/scholar?q=transformers">Google Scholar Paper</a>
      <p>Academic citations and peer-reviewed publications indexed on Google Scholar.</p>
    </div>
    <div class="result">
      <a href="https://yahoo.com/news/economy">Yahoo News Economy Report</a>
      <p>Market analysis and economic indicators reported by Yahoo News today.</p>
    </div>
    <div class="result">
      <a href="https://www.google.com/preferences">Google Search Settings</a>
      <p>Configure your Google Search preferences and SafeSearch options here.</p>
    </div>
  `);
  const results = serp.extract(doc, { originHosts: ["google.com"], maxResults: 10 });
  const byUrl = new Map(results.map((r) => [r.url, r]));
  assert.equal(byUrl.get("https://site.com/news/headline")?.title, "Major Policy Announcement");
  assert.ok(byUrl.has("https://blog.google/technology/ai/update/"));
  assert.ok(byUrl.has("https://scholar.google.com/scholar?q=transformers"));
  assert.ok(byUrl.has("https://yahoo.com/news/economy"));
  assert.ok(!byUrl.has("https://www.google.com/preferences"));
});
