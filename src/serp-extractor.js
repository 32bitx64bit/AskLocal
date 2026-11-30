/*
 * Universal SERP (search-engine results page) link extractor.
 *
 * Engine-agnostic: given a rendered SERP document (or any root element) it
 * returns organic results as { url, title, snippet, hostname, position }.
 * Known engines pass optional `hints` (CSS selectors) for precision, but the
 * heuristic backbone works on any search engine, known or unknown, because it
 * looks for the universal SERP shape: a card containing an external link (the
 * title), a URL line, and a description block.
 *
 * This file is injected into hidden search tabs by the background service
 * worker (chrome.scripting) and runs against the live document.
 */
(function (global) {
  "use strict";

  const MAX_TITLE = 240;
  const MAX_SNIPPET = 520;
  const MIN_TITLE_TEXT = 2;
  const MIN_SNIPPET_TEXT = 40;

  // Text that is never a result title. Single-phrase, anchored.
  const BOILERPLATE_RE =
    /^(cached|similar(\s+pages)?|translate(\s+this\s+page)?|view\s+cache|more(\s+results)?|all\s+results|next(\s+page)?|previous(\s+page)?|prev|images?|videos?|news|maps|shopping|web|books|flights|finance|sign\s+in|log\s+in|login|sign\s+up|feedback|report|share|save|bookmark|visit\s+(site|page|website)?|go\s+to\s+(site|website)|anonymous\s+view|open\s+(in\s+new\s+tab|link)|remove|not\s+interested|why\s+this\s+ad|sponsored|ad|menu|search|filter|tools|settings)$/i;

  // Class/id fragments that mark non-organic regions. Nodes matching these are
  // dropped before extraction so sidebars, carousels and ads do not leak in as results.
  const NOISE_CLASS_RE =
    /\b(menu|sidebar|side-bar|footer|header|navbar|navigation|pagination|pager|related|related-searches|people-also|trending|carousel|cookie|consent|gdpr|promo|advert|advertisement|sponsor|sponsored|social|comment|breadcrumb|weather|stock|calculator|local-results|maps-and-directions|image-result|discover|explore)\b/i;

  const LAYOUT_MODIFIER_TOKEN_RE =
    /^(?:(?:[a-z0-9-]+-)?(?:has|with|no)-(?:sidebar|side-bar|header|footer|menu|nav|navigation)|page-header|layout-[a-z0-9-]+)$/i;

  const NOISE_TAG_SELECTOR =
    "script,style,noscript,template,svg,canvas,iframe,form,button,select,aside,nav,header,footer";

  const ALLOWED_GOOGLE_SUBDOMAIN_RE =
    /^(?:(?:scholar|docs|drive|cloud|developers|news|books|patents|play|store|fonts|firebase|colab\.research)\.google(?:\.[a-z]{2,3})+|(?:blog|ai|research)\.google)$/i;

  const SERP_NAV_HOST_RE =
    /^(?:accounts|policies|consent|myaccount|support)\.(?:google|yahoo|bing|duckduckgo|brave|startpage)\.[a-z.]+$|^(?:search\.brave\.com|html\.duckduckgo\.com|duckduckgo\.com|startpage\.com|bing\.com|search\.yahoo\.com|r\.search\.yahoo\.com|consent\.yahoo\.com|login\.yahoo\.com)$/i;

  // Query params whose value is the real destination URL (redirect unwrapping).
  const REDIRECT_PARAM_KEYS = [
    "uddg", "url", "u", "q", "rurl", "goto", "dest", "destination",
    "redirect", "redirect_url", "redirect_to", "to", "target", "href"
  ];

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  // Light cleanup for titles captured in universal (no-hint) mode: drop a
  // trailing URL breadcrumb (" ... › a › b"), or keep the headline when the
  // leading prefix is a host/domain breadcrumb ("site.com › news › Headline").
  function cleanTitleNoise(title, host = "") {
    const chevron = title.indexOf("\u203a");
    if (chevron <= 0) return title;
    const prefix = title.slice(0, chevron).trim();
    const normalizedHost = normalizeHost(host);
    const normalizedPrefix = normalizeHost(prefix);
    const prefixLooksLikeHost = (prefix.includes(".") && !/\s/.test(prefix))
      || (normalizedHost && normalizedPrefix && (
        normalizedPrefix === normalizedHost
        || normalizedPrefix.endsWith("." + normalizedHost)
        || normalizedHost.endsWith("." + normalizedPrefix)
      ));
    if (prefixLooksLikeHost) {
      const lastChevron = title.lastIndexOf("\u203a");
      const after = title.slice(lastChevron + 1).trim();
      if (after && after.length >= MIN_TITLE_TEXT && !isBoilerplate(after)) return after;
    }
    return prefix;
  }

  // Last-resort title built from the URL when no readable title text is present.
  // The link itself is the valuable part; a derived title keeps it usable.
  function deriveTitleFromUrl(href, host) {
    try {
      const url = new URL(href);
      const segment = url.pathname.split("/").filter(Boolean).pop() || "";
      let title = decodeURIComponent(segment).replace(/[_+]+/g, " ").trim();
      if (title.length < MIN_TITLE_TEXT) title = host || url.hostname;
      return cleanText(title).slice(0, MAX_TITLE);
    } catch {
      return cleanText(host).slice(0, MAX_TITLE);
    }
  }

  function isBoilerplate(text) {
    const t = cleanText(text);
    if (!t) return true;
    if (BOILERPLATE_RE.test(t)) return true;
    // Pure URL / path strings are not titles.
    if (/^https?:\/\/\S+$/i.test(t)) return true;
    if (/^\/[a-z0-9_\-./?=&%]+$/i.test(t) && t.length < 80) return true;
    return false;
  }

  function normalizeHost(value) {
    return String(value || "").replace(/^www\./, "").toLowerCase();
  }

  function isInternalLink(url, originHosts) {
    const host = normalizeHost(url.hostname);
    if (!host) return true;
    if (ALLOWED_GOOGLE_SUBDOMAIN_RE.test(host)) return false;
    return originHosts.some((origin) => {
      const o = normalizeHost(origin);
      if (o === "google.com" || /^google\.[a-z.]+$/i.test(o)) {
        return host === o
          || (/^(?:accounts|policies|maps|consent|myaccount|support|images|translate)\./i.test(host) && host.endsWith("." + o));
      }
      return host === o || host.endsWith("." + o) || o.endsWith("." + host);
    });
  }

  function isNoiseHost(host, originHosts) {
    const h = normalizeHost(host);
    if (!h) return true;
    if (ALLOWED_GOOGLE_SUBDOMAIN_RE.test(h)) return false;
    if (SERP_NAV_HOST_RE.test(h)) return true;
    return isInternalLink({ hostname: h }, originHosts);
  }

  function unwrapRedirect(href, baseUrl) {
    let url;
    try {
      url = new URL(href, baseUrl || undefined);
    } catch {
      return href;
    }
    for (const key of REDIRECT_PARAM_KEYS) {
      const value = url.searchParams.get(key);
      if (!value) continue;
      if (/^https?:\/\//i.test(value)) {
        try {
          return new URL(value).href;
        } catch {
          /* ignore malformed inner url */
        }
        continue;
      }
      // Bing wraps destinations as base64url inside `u` (with an `a1` marker).
      if (key === "u") {
        const decoded = decodeBingRedirectValue(value);
        if (decoded) return decoded;
      }
    }
    return url.href;
  }

  // Bing encodes the real destination as base64url in the `u` query param,
  // prefixed with a version marker such as "a1". This reverses that so the
  // extractor sees the real result URL.
  function decodeBingRedirectValue(value) {
    let v = String(value || "").replace(/^a\d+/, "");
    v = v.replace(/-/g, "+").replace(/_/g, "/");
    while (v.length % 4) v += "=";
    try {
      const decoded = atob(v);
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch {
      /* not base64 */
    }
    return null;
  }

  function looksLikeResultClass(el) {
    const cls = `${el.className || ""} ${el.id || ""}`;
    return /(^|\s|_)(result|snippet|item|card|organic|web-?result|algo|search-?result|link|entry)(\s|$|[-_])/i.test(cls);
  }

  function nodeHasManyLinks(el, limit) {
    return el.querySelectorAll ? el.querySelectorAll("a[href]").length > limit : false;
  }

  // Climb from an anchor to its enclosing result card. Prefer an ancestor whose
  // class signals a result card; otherwise climb a few levels so the card
  // usually includes the title, URL and description together.
  function findCard(anchor, maxDepth) {
    let node = anchor.parentElement;
    let fallback = node;
    let depth = 0;
    while (node && depth < (maxDepth || 6) && node.tagName !== "BODY" && node.tagName !== "HTML") {
      if (looksLikeResultClass(node)) return node;
      fallback = node;
      node = node.parentElement;
      depth += 1;
    }
    return fallback || anchor;
  }

  function pickTitleFromHeading(card, current) {
    if (current && current.length >= 24) return current;
    const heading = card.querySelector
      ? card.querySelector("h1,h2,h3,h4,h5,[role='heading']")
      : null;
    if (heading) {
      const text = cleanText(heading.textContent);
      if (text.length > current.length && !isBoilerplate(text)) return text.slice(0, MAX_TITLE);
    }
    return current;
  }

  // Find the largest descriptive text block in the card that is not the title,
  // not a URL line, and not a link-heavy nav strip.
  function pickSnippet(card, titleText, hints) {
    if (hints && hints.snippet && card.querySelector) {
      const node = card.querySelector(hints.snippet);
      if (node) {
        const text = cleanText(node.textContent);
        if (text.length >= MIN_SNIPPET_TEXT) return text.slice(0, MAX_SNIPPET);
      }
    }
    let best = "";
    const candidates = card.querySelectorAll
      ? card.querySelectorAll("p,span,div,section,li,blockquote")
      : [];
    for (const el of candidates) {
      if (nodeHasManyLinks(el, 1)) continue;
      const text = cleanText(el.textContent);
      if (text.length < MIN_SNIPPET_TEXT || text.length > MAX_SNIPPET + 160) continue;
      if (titleText && text.length <= titleText.length + 4) {
        if (text.includes(titleText) || titleText.includes(text)) continue;
      }
      if (/^https?:\/\/\S+$/i.test(text)) continue;
      if (NOISE_CLASS_RE.test(`${el.className || ""} ${el.id || ""}`)) continue;
      if (text.length > best.length) best = text;
    }
    return best.slice(0, MAX_SNIPPET);
  }

  function resolveCandidates(root, hints) {
    if (!root.querySelectorAll) return [];
    if (hints && hints.container) {
      let containers = [];
      try {
        containers = Array.from(root.querySelectorAll(hints.container));
      } catch {
        containers = [];
      }
      if (containers.length) return containers;
    }
    // No (or no matching) hint: build cards from every external anchor.
    const anchors = Array.from(root.querySelectorAll("a[href]"));
    const cards = [];
    const seen = new Set();
    for (const anchor of anchors) {
      const card = findCard(anchor, 6);
      if (!card || seen.has(card)) continue;
      seen.add(card);
      cards.push(card);
    }
    return cards;
  }

  function collectCard(card, baseUrl, originHosts, hints) {
    const linkEls = card.matches && card.matches("a[href]")
      ? [card]
      : Array.from(card.querySelectorAll ? card.querySelectorAll("a[href]") : []);

    const scored = [];
    for (const a of linkEls) {
      const raw = a.getAttribute("href") || "";
      if (!raw || raw.startsWith("#") || raw.startsWith("javascript:")) continue;
      const resolved = unwrapRedirect(raw, baseUrl);
      let url;
      try {
        url = new URL(resolved);
      } catch {
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (isNoiseHost(url.hostname, originHosts)) continue;
      if (isInternalLink(url, originHosts)) continue;
      const text = cleanText(a.textContent);
      // Skip empty/boilerplate anchors but keep them as URL sources for the card
      // (e.g. an icon link may carry the destination even if title text is elsewhere).
      scored.push({ a, url: url.href, host: normalizeHost(url.hostname), text, len: text.length, boilerplate: isBoilerplate(text) });
    }
    if (!scored.length) return null;

    let titleNode = null;
    if (hints && hints.title && card.querySelector) {
      titleNode = card.querySelector(hints.title);
    }
    const titleAnchor = titleNode
      ? (titleNode.matches && titleNode.matches("a[href]")
        ? titleNode
        : (titleNode.closest && titleNode.closest("a[href]")) || (titleNode.querySelector && titleNode.querySelector("a[href]")))
      : null;
    const hintedChoice = titleAnchor ? scored.find((item) => item.a === titleAnchor) : null;

    // Prefer the title node's anchor when hints.title identifies one; otherwise
    // pick the non-boilerplate anchor with the longest text.
    let chosen = hintedChoice || null;
    if (!chosen) {
      for (const item of scored) {
        if (item.boilerplate) continue;
        if (item.len < MIN_TITLE_TEXT) continue;
        if (!chosen || item.len > chosen.len) chosen = item;
      }
    }
    // Fallback: any anchor with usable text.
    if (!chosen) {
      chosen = scored
        .filter((item) => item.len >= MIN_TITLE_TEXT)
        .sort((a, b) => b.len - a.len)[0];
    }
    if (!chosen) return null;

    // Prefer an explicit title element when hints name one (authoritative),
    // otherwise fall back to the title link's own text.
    let title = "";
    let titleFromHint = false;
    if (titleNode) {
      const hintedText = cleanText(titleNode.textContent);
      if (hintedText.length >= MIN_TITLE_TEXT && !isBoilerplate(hintedText)) {
        title = hintedText;
        titleFromHint = true;
      }
    }
    if (!titleFromHint) {
      title = cleanText(chosen.text);
      if (!title || title.length < MIN_TITLE_TEXT || isBoilerplate(title)) {
        title = cleanText(titleNode ? titleNode.textContent : "");
      }
      title = pickTitleFromHeading(card, title);
      title = cleanTitleNoise(title, chosen.host);
    }
    title = title.slice(0, MAX_TITLE);
    // The link is the priority. If the title is still weak (a raw URL, a nav
    // label that slipped through, etc.) derive a readable title from the URL
    // rather than discarding the result.
    if (title.length < MIN_TITLE_TEXT || isBoilerplate(title)) {
      title = deriveTitleFromUrl(chosen.url, chosen.host);
    }
    if (title.length < MIN_TITLE_TEXT) return null;

    const snippet = pickSnippet(card, title, hints);

    return {
      url: chosen.url,
      title,
      snippet,
      hostname: chosen.host,
      position: 0
    };
  }

  function normalizeResultKey(url) {
    try {
      const u = new URL(url);
      u.hash = "";
      return u.href.replace(/\/$/, "").toLowerCase();
    } catch {
      return String(url || "").toLowerCase();
    }
  }

  function hasNoiseClassOrId(node) {
    const tokens = `${node.className || ""} ${node.id || ""}`
      .trim()
      .split(/\s+/)
      .filter((token) => token && !LAYOUT_MODIFIER_TOKEN_RE.test(token));
    if (!tokens.length) return false;
    return NOISE_CLASS_RE.test(tokens.join(" "));
  }

  function containsSearchContent(node, baseUrl, originHosts, hints) {
    if (!node.querySelectorAll) return false;
    if (hints && hints.container) {
      try {
        if (node.querySelector(hints.container)) return true;
      } catch {
        /* ignore invalid selector */
      }
    }
    let resultCards = 0;
    for (const el of node.querySelectorAll("[class],[id]")) {
      if (looksLikeResultClass(el)) {
        resultCards += 1;
        if (resultCards >= 3) return true;
      }
    }
    let externalLinks = 0;
    for (const a of node.querySelectorAll("a[href]")) {
      const raw = a.getAttribute("href") || "";
      if (!raw || raw.startsWith("#") || raw.startsWith("javascript:")) continue;
      let url;
      try {
        url = new URL(unwrapRedirect(raw, baseUrl));
      } catch {
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (isNoiseHost(url.hostname, originHosts) || isInternalLink(url, originHosts)) continue;
      externalLinks += 1;
      if (externalLinks >= 3) return true;
    }
    return false;
  }

  function extract(root, options) {
    const opts = options || {};
    const baseUrl = opts.origin || (typeof location !== "undefined" && location.href) || "";
    const originHosts = Array.isArray(opts.originHosts) ? opts.originHosts : [];
    const hints = opts.hints && typeof opts.hints === "object" ? opts.hints : null;
    const maxResults = Math.max(1, Number(opts.maxResults) || 10);

    const doc = (root && (root.ownerDocument || (root.nodeType === 9 ? root : null))) || (typeof document !== "undefined" ? document : null);
    const source = root || doc;

    if (!source || !source.querySelectorAll) return [];
    // Clone so extraction never strips the live page (captcha widgets, PoW buttons).
    const workingRoot = source.cloneNode(true);

    // Strip obviously non-content nodes up front.
    workingRoot.querySelectorAll(NOISE_TAG_SELECTOR).forEach((node) => {
      const parent = node.parentElement;
      if (parent) parent.removeChild(node);
    });
    // Drop nodes whose class/id mark noise regions without pruning layout wrappers or result lists.
    workingRoot.querySelectorAll("[class],[id]").forEach((node) => {
      const parent = node.parentElement;
      if (!parent) return;
      if (node.tagName === "BODY" || node.tagName === "MAIN" || node.tagName === "HTML") return;
      if (looksLikeResultClass(node)) return;
      if (!hasNoiseClassOrId(node)) return;
      if (containsSearchContent(node, baseUrl, originHosts, hints)) return;
      parent.removeChild(node);
    });

    const candidates = resolveCandidates(workingRoot, hints);
    const results = [];
    const seen = new Set();
    for (const card of candidates) {
      if (results.length >= maxResults * 2) break;
      const result = collectCard(card, baseUrl, originHosts, hints);
      if (!result) continue;
      const key = normalizeResultKey(result.url);
      if (seen.has(key)) continue;
      seen.add(key);
      result.position = results.length + 1;
      results.push(result);
    }
    return results.slice(0, maxResults);
  }

  const CHALLENGE_TEXT_RE = /i.?m not a robot|verify (?:you are|you.?re)(?: a)? human|confirm you.?re (?:a )?human|prove you(?: are|.?re)(?: a)? human|checking your browser|just a moment|attention required|unusual traffic|enable javascript(?: and cookies)?|making sure you.?re not a bot|please (?:verify|complete)(?: the)?(?: security)?(?: check)?|bot (?:check|detection)|are you (?:a )?human|human verification|solve (?:the )?(?:pow )?challenge|confirm you.?re a human being|you.?re not a bot|quick check before you continue/i;
  // Stricter subset used for dialogs: a modal over a normal page is only a challenge
  // when it says so unambiguously (cookie banners and sign-in prompts must not match).
  const MODAL_CHALLENGE_TEXT_RE = /i.?m not a robot|not a (?:robot|bot)\b|prove you(?: are|.?re)(?: a)? human|verify (?:you are|you.?re)(?: a)? human|confirm you.?re (?:a )?human|human verification|bot (?:check|detection)/i;
  // Progress phrases a check shows once it is actually computing. Deliberately
  // stricter than "verifying": a challenge page whose own heading says
  // "Verifying you're not a bot" is waiting for us, not working for us.
  const SOLVING_TEXT_RE = /\bverifying you(?: are|.?re) human\b|verification (?:in progress|complete)|redirect(?:ed|ing) to/i;
  const AUTO_SOLVE_TEXT_RE = /checking your browser|just a moment|verifying you(?: are|.?re) human|making sure you.?re not a bot|performing security (?:check|verification)|this (?:may|won.?t) take (?:a )?few seconds|proof of work/i;
  const CLICK_TEXT_RE = /i.?m not a robot|verify (?:you are|you.?re)(?: a)? human|verify(?: to continue)?|^verify$|begin(?: verification)?|start(?: verification)?|^continue$|confirm(?: you.?re human)?|pass(?: the)? check/i;
  const CLICK_SKIP_RE = /traditional captcha|privacy|terms|cookie|accept all|reject all|manage (?:cookies|options)|learn more|switch to|sign in|log in|subscribe/i;
  const PUZZLE_SELECTOR = [
    ".rc-imageselect", "#rc-imageselect", ".rc-imageselect-challenge",
    ".geetest_panel", ".geetest_fullpage_click",
    "[class*='hcaptcha'] [class*='task']", ".challenge-container .task-grid"
  ].join(",");
  const WIDGET_SELECTOR = [
    ".cf-turnstile", "#cf-turnstile", "iframe[src*='challenges.cloudflare.com']",
    "iframe[src*='turnstile']", ".g-recaptcha", "#g-recaptcha", "iframe[src*='recaptcha']",
    ".h-captcha", "iframe[src*='hcaptcha.com']", "altcha-widget",
    "#challenge-form", "#challenge-running", "#cf-challenge-running",
    "#captcha", ".pow-captcha", "[data-pow]", "[name='cf-turnstile-response']",
    "iframe[src*='captcha']"
  ].join(",");
  // Brave Search shows its proof-of-work check as a modal <dialog> over the fully
  // rendered results page: there is no widget markup and the page is not "thin", so
  // it has to be recognised by the dialog and its verify button.
  const MODAL_SELECTOR = "dialog[open], [role='dialog'], [role='alertdialog'], [aria-modal='true']";
  const POW_BUTTON_SELECTOR = "button[name='captcha-button'], [data-captcha-button]";
  // Brave's current full-page check (HTTP 429) is a jigsaw drag-slider built from
  // two canvases: there is no button to press, only a piece a person must drag
  // into the gap. Synthetic pointer events do not move it (verified: the
  // handlers ignore untrusted input), so it is treated as a puzzle.
  const SLIDER_PUZZLE_SELECTOR = ".captcha-slider-button, .captcha-wrapper .captcha-canvas";
  // A click starts the in-page proof-of-work; do not click the same control again
  // while it is still working (a second click would start a second computation).
  const CLICK_COOLDOWN_MS = 20000;
  const clickLog = global.__asklocalSerpClicks || (global.__asklocalSerpClicks = new WeakMap());

  const SERP_TITLE_RE = /\s(?:-\s*(?:Brave Search|Google Search|Startpage|Bing)|(?:at|—|-)\s*DuckDuckGo)\s*$/i;

  function pageText(doc, { includeTitle = true } = {}) {
    const title = includeTitle ? (doc.title || "") : "";
    const heading = doc.querySelector ? Array.from(doc.querySelectorAll("h1,h2,[role='heading']"))
      .slice(0, 4)
      .map((el) => el.textContent || "")
      .join(" ") : "";
    const body = (doc.body && doc.body.innerText) || "";
    const shadow = deepShadowText(doc);
    return `${title}\n${heading}\n${body}\n${shadow}`.slice(0, 6000);
  }

  function isVisible(el) {
    if (!el || el.disabled) return false;
    const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
    if (style && (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0)) {
      return false;
    }
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
    return rect.width >= 2 && rect.height >= 2;
  }

  // Like isVisible, but for containers: ignore opacity (modals fade in) and size
  // rules that only make sense for clickable controls.
  function isRendered(el) {
    if (!el) return false;
    const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
    return !(style && (style.visibility === "hidden" || style.display === "none"));
  }

  // The challenge's own control can be disabled: Brave ships its proof-of-work
  // button disabled until the worker is ready, and its handler still accepts a
  // programmatic click. Such a control counts as clickable while it is rendered
  // and has real geometry — only the disabled gate is lifted, never the
  // visibility rules that stop us clicking hidden or zero-size nodes.
  function isDisabledChallengeControl(el) {
    if (!el || !el.disabled) return false;
    const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
    if (style && (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0)) return false;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return Boolean(rect && rect.width >= 2 && rect.height >= 2);
  }

  // Shadow-DOM-aware queries. A challenge widget (or its button) can live inside
  // a web component; plain querySelectorAll stops at the shadow boundary, so the
  // check is detected but no click target is ever found. Walk every open shadow
  // root and collect matches across all of them. Bounded so a pathological page
  // cannot turn one query into a freeze.
  const MAX_DEEP_NODES = 20000;
  const MAX_SHADOW_DEPTH = 8;
  function* containers(root) {
    const stack = [{ node: root, depth: 0 }];
    let budget = MAX_DEEP_NODES;
    while (stack.length && budget > 0) {
      const { node, depth } = stack.pop();
      budget -= 1;
      yield node;
      if (depth >= MAX_SHADOW_DEPTH || !node.querySelectorAll) continue;
      let hosts;
      try {
        hosts = Array.from(node.querySelectorAll("*"));
      } catch {
        continue;
      }
      for (const host of hosts) {
        budget -= 1;
        if (budget <= 0) break;
        if (host.shadowRoot) stack.push({ node: host.shadowRoot, depth: depth + 1 });
      }
    }
  }
  function deepQueryAll(root, selector) {
    const found = [];
    const seen = new Set();
    for (const node of containers(root)) {
      let matches;
      try {
        matches = node.querySelectorAll(selector);
      } catch {
        continue;
      }
      for (const el of matches) {
        if (seen.has(el)) continue;
        seen.add(el);
        found.push(el);
      }
    }
    return found;
  }
  function deepQuery(root, selector) {
    return deepQueryAll(root, selector)[0] || null;
  }
  // Text rendered inside shadow roots never appears in body.innerText, so a
  // challenge announced by a web component would otherwise look like a blank
  // page. Append it (bounded) for detection.
  function deepShadowText(doc, limit = 2000) {
    let text = "";
    for (const node of containers(doc)) {
      const inner = cleanText(node.textContent || "");
      if (!inner || node === doc || node.nodeType === 9) continue;
      text += ` ${inner}`;
      if (text.length >= limit) break;
    }
    return text.slice(0, limit);
  }

  function findModalChallenge(doc) {
    let modals = [];
    try {
      modals = deepQueryAll(doc, MODAL_SELECTOR);
    } catch {
      return null;
    }
    for (const modal of modals) {
      if (!isRendered(modal)) continue;
      if (deepQuery(modal, POW_BUTTON_SELECTOR)) return modal;
      const text = cleanText(modal.innerText || modal.textContent);
      if (text.length <= 800 && MODAL_CHALLENGE_TEXT_RE.test(text)) return modal;
    }
    return null;
  }

  // True once the page is already computing (or has finished) the check, so the
  // caller should wait instead of clicking again.
  function isChallengeSolving(scope) {
    if (!scope || !scope.querySelector) return false;
    if (scope.matches && scope.matches("[data-state='verifying'], [data-state='solved']")) return true;
    if (scope.querySelector("[data-state='verifying'], [data-state='solved'], [aria-busy='true']")) return true;
    const button = deepQuery(scope, POW_BUTTON_SELECTOR);
    if (button && button.querySelector("[role='progressbar']")) return true;
    // A disabled control means "working" only after this page has been clicked:
    // Brave ships the control disabled until its worker is ready, and reading
    // that as already-solving would suppress the only click that starts it.
    if (button && clickLog.has(button) && button.disabled) return true;
    return SOLVING_TEXT_RE.test(cleanText(scope.innerText || scope.textContent).slice(0, 600));
  }

  function elementLabel(el) {
    if (!el) return "";
    const labelled = el.getAttribute && (
      el.getAttribute("aria-label")
      || el.getAttribute("title")
      || el.getAttribute("value")
      || el.getAttribute("name")
    );
    return cleanText([el.innerText, el.textContent, labelled, el.value].filter(Boolean).join(" ")).slice(0, 180);
  }

  function challengeUrlHint() {
    try {
      const href = String((typeof location !== "undefined" && location.href) || "");
      return /\/captcha\b|\/challenge\b|cdn-cgi\/challenge|\/sorry\b|\/sorry\/|challenge-platform|bot[-_]?check/i.test(href);
    } catch {
      return false;
    }
  }

  function inspectChallenge(root) {
    const doc = (root && (root.ownerDocument || (root.nodeType === 9 ? root : null)))
      || (typeof document !== "undefined" ? document : null)
      || root;
    if (!doc || !doc.querySelector) {
      return { detected: false, kind: "", requiresHuman: false, clickable: false, autoSolving: false, label: "" };
    }

    const rawTitle = doc.title || "";
    const isSerpTitle = SERP_TITLE_RE.test(rawTitle);
    const text = pageText(doc, { includeTitle: !isSerpTitle });
    const linkCount = doc.querySelectorAll("a[href]").length;
    const thinPage = text.length < 2800 && linkCount < 16;
    const puzzle = deepQuery(doc, PUZZLE_SELECTOR) || deepQuery(doc, SLIDER_PUZZLE_SELECTOR);
    const widget = deepQuery(doc, WIDGET_SELECTOR);
    const effectiveTitle = isSerpTitle ? "" : rawTitle;
    const strongText = CHALLENGE_TEXT_RE.test(effectiveTitle) || CHALLENGE_TEXT_RE.test(text);
    const urlHint = challengeUrlHint();
    const modal = findModalChallenge(doc);
    const detected = Boolean(puzzle || widget || urlHint || modal || (thinPage && strongText));
    // Over a normal results page the full page text says nothing about the check
    // ("verifying" is an ordinary word), so judge progress by the dialog alone.
    const scope = modal || doc.body || doc;
    const scopeText = modal ? cleanText(modal.innerText || modal.textContent) : text;
    const solving = Boolean(detected && !puzzle && isChallengeSolving(scope));
    // A challenge control that is waiting to be pressed is an invitation, not a
    // computation already under way: only fall back to the page text when no
    // control exists, so a "verify" button is clicked instead of waited out.
    let challengeControl = null;
    let autoSolving = Boolean(detected && !puzzle && solving);
    if (detected && !puzzle && !solving) {
      challengeControl = findChallengeClickTarget(modal || doc);
      if (!challengeControl) autoSolving = AUTO_SOLVE_TEXT_RE.test(scopeText);
    }
    const clickTarget = autoSolving ? null : challengeControl;

    let kind = "";
    if (puzzle) kind = "puzzle";
    else if (widget && /turnstile|cloudflare/i.test(widget.outerHTML || widget.className || "")) kind = "turnstile";
    else if (widget && /recaptcha/i.test(widget.outerHTML || widget.className || widget.src || "")) kind = "recaptcha";
    else if (modal || clickTarget || /not a robot|proof of work|pow/i.test(scopeText)) kind = "pow";
    else if (autoSolving) kind = "interstitial";
    else if (detected) kind = "challenge";

    return {
      detected,
      kind,
      requiresHuman: Boolean(puzzle),
      clickable: Boolean(clickTarget),
      autoSolving,
      label: elementLabel(clickTarget) || (detected ? cleanText((doc.title || text).slice(0, 120)) : "")
    };
  }

  function findChallengeClickTarget(doc) {
    const nodes = deepQueryAll(doc,
      "button, input[type=submit], input[type=button], input[type=checkbox], a[role=button], [role=button], [role=checkbox], label, .mark, .cb-lb"
    );
    let best = null;
    let bestScore = 0;
    for (const el of nodes) {
      const label = elementLabel(el) || elementLabel(el.closest && el.closest("label,button,.cb-lb"));
      if (CLICK_SKIP_RE.test(label)) continue;
      let score = 0;
      if (el.matches && el.matches(POW_BUTTON_SELECTOR)) score += 8;
      if (CLICK_TEXT_RE.test(label)) score += 6;
      if (/not a robot/i.test(label)) score += 4;
      if (el.matches && el.matches("input[type=checkbox], [role=checkbox]")) score += 2;
      if (el.tagName === "BUTTON" || (el.getAttribute && el.getAttribute("type") === "submit")) score += 1;
      if (score < 6) continue;
      // A disabled control is still the challenge's own button when its label
      // says so: Brave ships "I'm not a robot" disabled until its proof-of-work
      // worker is ready, and its handler accepts the programmatic click.
      if (!isVisible(el) && !isDisabledChallengeControl(el)) continue;
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }
    return bestScore >= 6 ? best : null;
  }

  function realClick(el, options) {
    if (!el) return false;
    try {
      el.scrollIntoView?.({ block: "center", inline: "center" });
    } catch {
      /* ignore */
    }
    const win = el.ownerDocument?.defaultView;
    const PointerCtor = (win && win.PointerEvent) || MouseEvent;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    const point = {
      clientX: rect && rect.width ? rect.left + rect.width / 2 : 0,
      clientY: rect && rect.height ? rect.top + rect.height / 2 : 0
    };
    // composed so the events cross a shadow boundary when the control lives
    // inside a web component, and view so they carry the right window.
    const opts = {
      bubbles: true, cancelable: true, composed: true,
      view: win || undefined, button: 0, buttons: 1,
      clientX: point.clientX, clientY: point.clientY
    };
    // Brave ships its proof-of-work control disabled until the worker is ready;
    // its handler still accepts a programmatic click, so lift the gate for the
    // duration of this one click.
    const wasDisabled = Boolean(options?.allowDisabled) && Boolean(el.disabled);
    if (wasDisabled) {
      try { el.disabled = false; } catch { /* ignore */ }
    }
    try {
      try { el.focus?.({ preventScroll: true }); } catch { /* ignore */ }
      try { el.dispatchEvent(new PointerCtor("pointerover", opts)); } catch { /* ignore */ }
      try { el.dispatchEvent(new PointerCtor("pointerenter", opts)); } catch { /* ignore */ }
      try { el.dispatchEvent(new MouseEvent("mouseover", opts)); } catch { /* ignore */ }
      try { el.dispatchEvent(new PointerCtor("pointerdown", opts)); } catch { /* ignore */ }
      try { el.dispatchEvent(new MouseEvent("mousedown", opts)); } catch { /* ignore */ }
      try { el.dispatchEvent(new MouseEvent("mouseup", opts)); } catch { /* ignore */ }
      try { el.dispatchEvent(new PointerCtor("pointerup", opts)); } catch { /* ignore */ }
      // Exactly one click. Dispatching a click event and then calling click() fires two
      // before the page has disabled the button, which starts the proof-of-work twice.
      try {
        if (typeof el.click === "function") el.click();
        else el.dispatchEvent(new MouseEvent("click", opts));
      } catch { /* ignore */ }
    } finally {
      if (wasDisabled) {
        try { el.disabled = true; } catch { /* ignore */ }
      }
    }
    if (el.tagName === "INPUT" && el.type === "checkbox" && !el.checked) {
      try {
        el.checked = true;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } catch {
        /* ignore */
      }
    }
    return true;
  }

  function tryPassChallenge(root) {
    const info = inspectChallenge(root);
    if (!info.detected || info.requiresHuman) return { ...info, clicked: false };
    // The page is already computing the check (or auto-starts it): just wait.
    if (info.autoSolving) return { ...info, clicked: false };
    const doc = (root && (root.ownerDocument || (root.nodeType === 9 ? root : null)))
      || (typeof document !== "undefined" ? document : null)
      || root;
    const modal = findModalChallenge(doc);
    const explicitSignal = Boolean(deepQuery(doc, WIDGET_SELECTOR) || modal || challengeUrlHint());
    const scope = modal || doc;
    const target = findChallengeClickTarget(scope);
    const fallback = (!target && explicitSignal) ? fallbackChallengeClickTarget(scope) : null;
    if (!target && !fallback) return { ...info, clickable: false, clicked: false };
    const el = target || fallback;
    const lastClick = clickLog.get(el);
    if (lastClick && Date.now() - lastClick < CLICK_COOLDOWN_MS) {
      return { ...info, clickable: true, clicked: false, autoSolving: true };
    }
    clickLog.set(el, Date.now());
    // A click starts the in-page work, so from here on the caller is waiting on it.
    return { ...info, clickable: true, clicked: realClick(el, { allowDisabled: Boolean(target) }), autoSolving: true };
  }

  function fallbackChallengeClickTarget(doc) {
    const nodes = deepQueryAll(doc,
      "input[type=checkbox], [role=checkbox], button, input[type=submit], input[type=button], .mark, .cb-lb"
    );
    return nodes.find((el) => isVisible(el) && !CLICK_SKIP_RE.test(elementLabel(el))) || null;
  }

  global.AskLocalSerp = { extract, inspectChallenge, tryPassChallenge };
})(typeof globalThis !== "undefined" ? globalThis : this);
