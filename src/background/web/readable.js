import { api } from "../api.js";
import {
  cleanReadableText,
  cleanSearchSnippet,
  decodeHtml,
  extractBalancedElements,
  findBalancedTagEnd,
  htmlToReadableText,
  removeJunkHtml,
  stripHtml
} from "../../lib/text.js";
import {
  isAllowedHttpUrl,
  isLikelySearchNoiseUrl,
  normalizeSourceUrl
} from "../../lib/url.js";
import {
  cloneJson,
  uniqueBy
} from "../../lib/utils.js";

/** Recent page reads, so follow-ups and repeated gets skip the network. */
const PAGE_CACHE = new Map();
const PAGE_CACHE_TTL_MS = 10 * 60 * 1000;
const PAGE_CACHE_LIMIT = 30;
const PAGE_FETCH_TIMEOUT_MS = 15 * 1000;

export async function collectWebPageInBackground(url, maxChars, signal = null) {
  const cacheKey = `${maxChars}:${url}`;
  const cached = PAGE_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < PAGE_CACHE_TTL_MS) return cloneJson(cached.page);
  const page = await collectWebPageUncached(url, maxChars, signal);
  if (page?.ok) {
    PAGE_CACHE.delete(cacheKey);
    PAGE_CACHE.set(cacheKey, { at: Date.now(), page: cloneJson(page) });
    while (PAGE_CACHE.size > PAGE_CACHE_LIMIT) PAGE_CACHE.delete(PAGE_CACHE.keys().next().value);
  }
  return page;
}

async function collectWebPageUncached(url, maxChars, signal = null) {
  if (!isAllowedHttpUrl(url)) {
    return {
      ok: false,
      source: "web_page",
      url,
      error: "Only http(s) URLs can be opened.",
      text: "",
      links: []
    };
  }

  try {
    return await fetchReadableUrl(url, maxChars, signal);
  } catch (error) {
    return {
      ok: false,
      source: "web_page",
      url,
      error: error.message || "Could not read page.",
      text: "",
      links: []
    };
  }
}

function createFetchSignal(externalSignal, timeoutMs = PAGE_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Timed out reading the web page."));
  }, timeoutMs);
  const onExternalAbort = () => controller.abort(externalSignal?.reason || new DOMException("Aborted", "AbortError"));
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener?.("abort", onExternalAbort);
    }
  };
}

function isReadableContentType(contentType) {
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!mime) return true;
  if (mime.startsWith("text/")) return true;
  return mime.includes("html") || mime.includes("xml") || mime.includes("json");
}

function looksBinaryPayload(raw) {
  const sample = String(raw || "").slice(0, 512);
  if (sample.startsWith("%PDF-")) return true;
  return /[\x00-\x08\x0e-\x1f]/.test(sample);
}

function extractMetaRefreshUrl(html, baseUrl) {
  const metaRe = /<meta\b([^>]+)>/gi;
  let match;
  while ((match = metaRe.exec(String(html || "")))) {
    const attrs = match[1];
    const httpEquiv = attrs.match(/\bhttp-equiv\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const equivValue = (httpEquiv?.[1] ?? httpEquiv?.[2] ?? httpEquiv?.[3] ?? "").trim().toLowerCase();
    if (equivValue !== "refresh") continue;
    const contentMatch = attrs.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const content = decodeHtml(contentMatch?.[1] ?? contentMatch?.[2] ?? "");
    const delayMatch = content.match(/^\s*(\d+)\s*;/);
    const delaySeconds = delayMatch ? Number(delayMatch[1]) : 0;
    if (delaySeconds > 10 && html.length > 4096) continue;
    const urlMatch = content.match(/;\s*url\s*=\s*(?:'([^']*)'|"([^"]*)"|([^\s;>]+))/i);
    const rawTarget = (urlMatch?.[1] ?? urlMatch?.[2] ?? urlMatch?.[3] ?? "").trim();
    if (!rawTarget) continue;
    try {
      const resolved = new URL(decodeHtml(rawTarget), baseUrl).href;
      if (isAllowedHttpUrl(resolved)) return resolved;
    } catch {
      continue;
    }
  }
  return "";
}

function detectUnreadableShellOrChallenge(raw, readable) {
  const html = String(raw || "");
  const title = String(readable?.title || "");
  const textLen = String(readable?.text || "").length;

  if (
    (/cf-browser-verification|__cf_chl_|challenge-platform|cdn-cgi\/challenge|checking your browser before accessing/i.test(html) && textLen < 600)
    || /attention required!\s*\|\s*cloudflare/i.test(title)
    || /^just a moment\.{0,3}$/i.test(title)
  ) {
    return "This page is gated by a Cloudflare/anti-bot check and could not be read directly.";
  }

  if (
    (/javascript is not available|enable javascript to run this app|please enable javascript|enable javascript and cookies/i.test(html) && textLen < 400)
    || (/<div\b[^>]*\bid=["'](?:root|app|__next|__nuxt)["'][^>]*>\s*<\/div>/i.test(html) && textLen < 120)
  ) {
    return "This page requires JavaScript to render (SPA shell) and has no readable static text.";
  }

  return "";
}

export async function fetchReadableUrl(url, maxChars, signal = null) {
  let currentUrl = url;
  try {
    for (let hop = 0; hop <= 2; hop += 1) {
      const { signal: fetchSignal, didTimeout, cleanup } = createFetchSignal(signal, PAGE_FETCH_TIMEOUT_MS);
      let finalUrl = currentUrl;
      let contentType = "";
      let raw = "";
      try {
        const response = await fetch(currentUrl, {
          credentials: "omit",
          redirect: "follow",
          signal: fetchSignal,
          headers: {
            Accept: "text/html,text/plain;q=0.9,*/*;q=0.5"
          }
        });
        if (!response.ok) throw new Error(`Request failed: ${response.status}`);
        finalUrl = response.url && isAllowedHttpUrl(response.url) ? response.url : currentUrl;
        contentType = String(response.headers.get("content-type") || "");
        if (!isReadableContentType(contentType)) {
          return {
            ok: false,
            source: "direct_fetch",
            url: finalUrl,
            error: `Unsupported content type (${contentType}): cannot read binary/PDF file as text.`,
            text: "",
            links: []
          };
        }
        raw = await response.text();
      } catch (error) {
        if (didTimeout()) throw new Error("Timed out reading the web page.");
        throw error;
      } finally {
        cleanup();
      }
      if (!contentType && looksBinaryPayload(raw)) {
        return {
          ok: false,
          source: "direct_fetch",
          url: finalUrl,
          error: "Unsupported binary content: cannot read file as text.",
          text: "",
          links: []
        };
      }

      const isHtml = contentType.toLowerCase().includes("html")
        || (!contentType && /<(?:!doctype|html|head|body|meta|article|main)\b/i.test(raw.slice(0, 2048)));
      if (isHtml && hop < 2) {
        const refreshTarget = extractMetaRefreshUrl(raw, finalUrl);
        if (refreshTarget && normalizeSourceUrl(refreshTarget) !== normalizeSourceUrl(finalUrl)) {
          currentUrl = refreshTarget;
          continue;
        }
      }

      const readable = isHtml
        ? extractReadableHtml(raw, finalUrl, maxChars)
        : {
          title: "",
          description: "",
          publishedAt: "",
          author: "",
          siteName: "",
          text: cleanReadableText(raw).slice(0, maxChars),
          links: []
        };

      if (isHtml) {
        const shellError = detectUnreadableShellOrChallenge(raw, readable);
        if (shellError) {
          return {
            ok: false,
            source: "direct_fetch",
            url: finalUrl,
            title: readable.title,
            description: readable.description,
            publishedAt: readable.publishedAt,
            author: readable.author,
            siteName: readable.siteName,
            collectedAt: new Date().toISOString(),
            text: "",
            links: [],
            error: shellError
          };
        }
      }

      return {
        ok: Boolean(readable.text),
        source: "direct_fetch",
        url: finalUrl,
        title: readable.title,
        description: readable.description,
        publishedAt: readable.publishedAt,
        author: readable.author,
        siteName: readable.siteName,
        collectedAt: new Date().toISOString(),
        text: readable.text.slice(0, maxChars),
        links: readable.links,
        error: readable.text ? "" : "No readable response text was found."
      };
    }
    return {
      ok: false,
      source: "direct_fetch",
      url: currentUrl,
      error: "Too many meta refresh redirects.",
      text: "",
      links: []
    };
  } catch (error) {
    return {
      ok: false,
      source: "direct_fetch",
      url: currentUrl,
      error: error.message || "Could not read page.",
      text: "",
      links: []
    };
  }
}

function parseHtmlMetaTags(html) {
  const map = new Map();
  const metaRe = /<meta\b([^>]+)>/gi;
  let match;
  while ((match = metaRe.exec(html))) {
    const attrs = match[1];
    const nameMatch = attrs.match(/\b(?:property|name|itemprop)\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const contentMatch = attrs.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const key = (nameMatch?.[1] ?? nameMatch?.[2] ?? "").trim().toLowerCase();
    const content = stripHtml(contentMatch?.[1] ?? contentMatch?.[2] ?? "");
    if (key && content && !map.has(key)) map.set(key, content);
  }
  return map;
}

function extractJsonLdMetadata(html) {
  let datePublished = "";
  let author = "";
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!datePublished && typeof node.datePublished === "string" && node.datePublished.trim()) {
      datePublished = stripHtml(node.datePublished);
    }
    if (!author && node.author) {
      if (typeof node.author === "string") {
        author = stripHtml(node.author);
      } else if (Array.isArray(node.author)) {
        const names = node.author
          .map((entry) => (typeof entry === "string" ? entry : entry?.name))
          .map((name) => stripHtml(name || ""))
          .filter(Boolean);
        if (names.length) author = names.join(", ");
      } else if (typeof node.author?.name === "string") {
        author = stripHtml(node.author.name);
      }
    }
    if (datePublished && author) return;
    for (const value of Object.values(node)) {
      if (value && typeof value === "object") walk(value);
    }
  };

  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json')[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      walk(JSON.parse(match[1]));
      if (datePublished && author) break;
    } catch {
      // Ignore malformed JSON-LD blocks.
    }
  }
  return { datePublished, author };
}

function extractTimeDatetime(html) {
  const match = html.match(/<time\b[^>]*\bdatetime\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/i);
  return stripHtml(match?.[1] ?? match?.[2] ?? "");
}

export function extractReadableHtml(html, baseUrl, maxChars) {
  const raw = String(html || "");
  const meta = parseHtmlMetaTags(raw);
  const jsonLd = extractJsonLdMetadata(raw);

  const title = stripHtml(
    meta.get("og:title")
    || meta.get("twitter:title")
    || raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    || raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]
    || ""
  );
  const description = stripHtml(
    meta.get("description")
    || meta.get("og:description")
    || meta.get("twitter:description")
    || ""
  );
  const siteName = meta.get("og:site_name") || "";

  const body = raw.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] || raw;
  const cleaned = removeJunkHtml(body);
  const selected = selectReadableHtmlCandidate(cleaned) || cleaned;
  const text = cleanReadableText(htmlToReadableText(selected)).slice(0, maxChars);
  const links = extractReadableLinks(selected, baseUrl);

  const publishedAt = meta.get("article:published_time")
    || meta.get("og:article:published_time")
    || meta.get("pubdate")
    || meta.get("publish-date")
    || meta.get("publish_date")
    || meta.get("date")
    || meta.get("datepublished")
    || jsonLd.datePublished
    || extractTimeDatetime(selected || raw);
  const author = meta.get("author")
    || meta.get("article:author")
    || meta.get("og:article:author")
    || jsonLd.author
    || "";

  return { title, description, publishedAt, author, siteName, text, links };
}

export function selectReadableHtmlCandidate(html) {
  const source = String(html || "");
  const candidates = [];

  for (const tag of ["article", "main"]) {
    for (const candidate of extractBalancedElements(source, tag)) {
      const text = cleanReadableText(htmlToReadableText(candidate));
      if (text.length >= 200) candidates.push({ html: candidate, score: scoreReadableText(text) });
    }
  }

  const roleMainRe = /<([a-z0-9-]+)\b[^>]*\brole\s*=\s*(?:"main"|'main')[^>]*>/gi;
  let match;
  while ((match = roleMainRe.exec(source))) {
    const end = findBalancedTagEnd(source, match.index, match[1]);
    if (end === -1) continue;
    const candidate = source.slice(match.index, end);
    const text = cleanReadableText(htmlToReadableText(candidate));
    if (text.length >= 200) candidates.push({ html: candidate, score: scoreReadableText(text) });
  }

  candidates.sort((left, right) => right.score - left.score);
  return candidates[0]?.html || "";
}

export function scoreReadableText(text) {
  const lines = String(text || "").split("\n").filter(Boolean);
  const paragraphCount = lines.filter((line) => line.length > 80).length;
  return text.length + paragraphCount * 200;
}

const BOILERPLATE_LINK_TITLE_RE = /^(?:skip to (?:main )?content|skip navigation|sign in|log in|sign up|register|subscribe|cookie settings|privacy policy|terms of (?:service|use))$/i;
const TAXONOMY_LINK_PATH_RE = /\/(?:tag|tags|category|categories|topic|topics|author|authors)(?:\/|$)/i;

export function extractReadableLinks(html, baseUrl) {
  const preferred = [];
  const secondary = [];
  for (const match of String(html || "").matchAll(/<a\b([^>]+)>([\s\S]*?)<\/a>/gi)) {
    const hrefMatch = match[1].match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? "";
    if (!rawHref) continue;
    let parsed;
    try {
      parsed = new URL(decodeHtml(rawHref), baseUrl);
    } catch {
      continue;
    }
    const url = parsed.href;
    if (!isAllowedHttpUrl(url) || isLikelySearchNoiseUrl(url)) continue;
    const title = cleanSearchSnippet(stripHtml(match[2])).slice(0, 180);
    if (!title || title.length < 3 || BOILERPLATE_LINK_TITLE_RE.test(title)) continue;
    const item = { title, url, snippet: "" };
    if (TAXONOMY_LINK_PATH_RE.test(parsed.pathname)) secondary.push(item);
    else preferred.push(item);
    if (preferred.length >= 40) break;
  }
  const chosen = preferred.length ? preferred : secondary;
  return uniqueBy(chosen, (link) => normalizeSourceUrl(link.url)).slice(0, 20);
}

