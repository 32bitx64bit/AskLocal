import { api } from "../api.js";
import {
  SEARCH_CHALLENGE_WAIT_MS,
  SEARCH_EMPTY_RECHECKS,
  SEARCH_EMPTY_RECHECK_MS,
  SEARCH_TAB_TIMEOUT_MS
} from "../constants.js";
import {
  cleanSearchSnippet,
  decodeHtml,
  stripHtml
} from "../../lib/text.js";
import {
  cleanSearchResultUrl,
  isLikelySearchNoiseUrl,
  normalizeSourceUrl
} from "../../lib/url.js";
import {
  clampNumber,
  cloneJson,
  sleep,
  throwIfAborted,
  uniqueBy
} from "../../lib/utils.js";
import {
  DEFAULT_SETTINGS
} from "../settings.js";

export const WEB_SEARCH_CACHE = new Map();
const WEB_SEARCH_CACHE_TTL_MS = 2 * 60 * 1000;
const WEB_SEARCH_CACHE_LIMIT = 24;
const DUCKDUCKGO_FETCH_TIMEOUT_MS = 12 * 1000;

export const SEARCH_ENGINE_REGISTRY = {
  brave: {
    label: "Brave",
    buildUrl: (query) => `https://search.brave.com/search?q=${encodeURIComponent(query)}`,
    originHosts: ["brave.com"],
    settleMs: 900,
    hints: { container: '.snippet[data-pos], .snippet[data-type="web"]', title: ".search-snippet-title, .title", snippet: ".snippet-description" }
  },
  duckduckgo: {
    label: "DuckDuckGo",
    buildUrl: (query) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    originHosts: ["duckduckgo.com"],
    settleMs: 600,
    hints: { container: ".result", title: ".result__a", snippet: ".result__snippet" }
  },
  startpage: {
    label: "Startpage",
    buildUrl: (query) => `https://www.startpage.com/sp/search?query=${encodeURIComponent(query)}`,
    originHosts: ["startpage.com"],
    settleMs: 900,
    hints: { container: ".w-gl__result, .result", title: ".result-title, .result-link", snippet: ".w-gl__description, .text" }
  },
  google: {
    label: "Google",
    buildUrl: (query) => `https://www.google.com/search?hl=en&q=${encodeURIComponent(query)}`,
    originHosts: ["google.com", "googleapis.com", "gstatic.com"],
    settleMs: 1400,
    hints: { container: "div.MjjYud, div.tF2Cxc, div.g", title: "h3", snippet: "div.VwiC3b, [data-sncf], [style*='line-clamp']" }
  },
  bing: {
    label: "Bing",
    buildUrl: (query) => `https://www.bing.com/search?q=${encodeURIComponent(query)}`,
    originHosts: ["bing.com"],
    settleMs: 1400,
    hints: { container: ".b_algo", title: "h2 a", snippet: ".b_caption p, p" }
  }
};
export function resolveSearchEngineOrder(settings) {
  let list = Array.isArray(settings?.webSearchEngines) && settings.webSearchEngines.length
    ? settings.webSearchEngines.slice()
    : DEFAULT_SETTINGS.webSearchEngines.slice();
  list = list.map((entry) => String(entry || "").trim().toLowerCase()).filter(Boolean);
  const ordered = [];
  for (const entry of list) {
    if (!ordered.includes(entry)) ordered.push(entry);
  }
  return ordered.length ? ordered : DEFAULT_SETTINGS.webSearchEngines.slice();
}
export function resolveSearchEngine(key, settings) {
  const name = String(key || "").trim().toLowerCase();
  if (name === "custom") {
    const template = String(settings?.webSearchCustomTemplate || "").trim();
    if (!template.includes("{q}")) return null;
    let originHost = "";
    try {
      originHost = new URL(template.replace("{q}", "asklocal")).hostname;
    } catch {
      originHost = "";
    }
    return {
      label: "Custom",
      buildUrl: (query) => template.replace("{q}", encodeURIComponent(query)),
      originHosts: originHost ? [originHost] : [],
      settleMs: 1400,
      hints: null
    };
  }
  const engine = SEARCH_ENGINE_REGISTRY[name];
  return engine ? { ...engine } : null;
}
export async function waitForSearchTab(tabId, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Search aborted.");
    const tab = await api.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error("Search tab closed before results loaded.");
    if (tab.status === "complete") return tab;
    await sleep(150);
  }
  return api.tabs.get(tabId).catch(() => null);
}
export function canRenderSearchTabs() {
  return Boolean(api.scripting?.executeScript || api.tabs?.executeScript);
}

async function injectSerpExtractor(tabId, allFrames = false) {
  try {
    if (api.scripting?.executeScript) {
      await api.scripting.executeScript({ target: { tabId, allFrames }, files: ["serp-extractor.js"] });
      return;
    }
    await api.tabs.executeScript(tabId, { file: "serp-extractor.js", allFrames });
  } catch (error) {
    if (!allFrames) throw error;
    await injectSerpExtractor(tabId, false);
  }
}

async function callSerpExtractor(tabId, method, args = [], { allFrames = false } = {}) {
  await injectSerpExtractor(tabId, allFrames);
  try {
    if (api.scripting?.executeScript) {
      const injections = await api.scripting.executeScript({
        target: { tabId, allFrames },
        func: (methodName, methodArgs) => {
          try {
            const serp = globalThis.AskLocalSerp || self.AskLocalSerp;
            const fn = serp && serp[methodName];
            return fn ? fn(document, ...methodArgs) : null;
          } catch {
            return null;
          }
        },
        args: [method, args]
      });
      return (injections || []).map((entry) => entry?.result);
    }

    const payload = JSON.stringify({ method, args }).replace(/</g, "\\u003c");
    const frameResults = await api.tabs.executeScript(tabId, {
      allFrames,
      code: `(function(p){try{var api=(globalThis.AskLocalSerp||self.AskLocalSerp);var fn=api&&api[p.method];return JSON.stringify(fn?fn.apply(null,[document].concat(p.args)):null);}catch(e){return "null";}})(${payload});`
    });
    return (Array.isArray(frameResults) ? frameResults : [frameResults]).map((text) => {
      try {
        return JSON.parse(String(text));
      } catch {
        return null;
      }
    });
  } catch (error) {
    if (!allFrames) throw error;
    return callSerpExtractor(tabId, method, args, { allFrames: false });
  }
}

function mergeChallengeReports(reports) {
  const merged = {
    detected: false,
    kind: "",
    requiresHuman: false,
    clickable: false,
    autoSolving: false,
    clicked: false,
    label: ""
  };
  for (const report of reports) {
    if (!report || typeof report !== "object") continue;
    if (report.detected) merged.detected = true;
    if (report.requiresHuman) merged.requiresHuman = true;
    if (report.clickable) merged.clickable = true;
    if (report.autoSolving) merged.autoSolving = true;
    if (report.clicked) merged.clicked = true;
    if (!merged.kind && report.kind) merged.kind = report.kind;
    if (!merged.label && report.label) merged.label = report.label;
  }
  return merged;
}

export async function inspectSearchChallengeOnTab(tabId) {
  try {
    return mergeChallengeReports(await callSerpExtractor(tabId, "inspectChallenge", [], { allFrames: true }));
  } catch {
    return mergeChallengeReports([]);
  }
}

export async function tryPassSearchChallengeOnTab(tabId) {
  try {
    return mergeChallengeReports(await callSerpExtractor(tabId, "tryPassChallenge", [], { allFrames: true }));
  } catch {
    return mergeChallengeReports([]);
  }
}

export async function runSerpExtractorOnTab(tabId, engine, url, maxResults) {
  const options = { origin: url, originHosts: engine.originHosts, hints: engine.hints, maxResults };
  const results = await callSerpExtractor(tabId, "extract", [options], { allFrames: false });
  const value = results.find((entry) => Array.isArray(entry));
  return Array.isArray(value) ? value : [];
}

function challengeFailureMessage(engine, challenge) {
  const label = engine.label || "Search";
  if (challenge?.requiresHuman) {
    return `${label} is blocked by a captcha that needs a person to solve it. Tell the user web search cannot continue until they complete that check, then retry. Do not retry the same query yourself.`;
  }
  return `${label} search failed: a bot check did not produce results. Tell the user the search engine blocked this request with a captcha/bot check. Do not retry the same query.`;
}

export async function runSerpTabSearch(engine, query, maxResults, signal, progress) {
  if (!canRenderSearchTabs()) {
    throw new Error("Scripting is unavailable; cannot render search results.");
  }
  const url = engine.buildUrl(query);
  let tabId = null;
  try {
    const tab = await api.tabs.create({ url, active: false });
    tabId = tab.id;
    await waitForSearchTab(tabId, SEARCH_TAB_TIMEOUT_MS, signal);
    if (engine.settleMs) await sleep(engine.settleMs);
    throwIfAborted(signal);

    let challenge = await tryPassSearchChallengeOnTab(tabId);
    if (!challenge.detected) {
      let results = await safeRunSerpExtractorOnTab(tabId, engine, url, maxResults);
      if (results.length) return results;
      // Some engines only show the check after the page hydrates, so an empty page
      // is not yet proof that there is nothing to pass. Look again briefly.
      for (let attempt = 0; attempt < SEARCH_EMPTY_RECHECKS && !challenge.detected; attempt += 1) {
        await sleep(SEARCH_EMPTY_RECHECK_MS);
        throwIfAborted(signal);
        challenge = await tryPassSearchChallengeOnTab(tabId);
        if (challenge.detected) break;
        results = await safeRunSerpExtractorOnTab(tabId, engine, url, maxResults);
        if (results.length) return results;
      }
    }
    if (challenge.requiresHuman) {
      throw new Error(challengeFailureMessage(engine, challenge));
    }
    if (challenge.detected) {
      await progress?.(`Passing a bot check on ${engine.label}...`);
      const results = await waitForChallengeSearchResults(tabId, engine, url, maxResults, signal);
      if (results.length) return results;
      throw new Error(challengeFailureMessage(engine, challenge));
    }

    return await runSerpExtractorOnTab(tabId, engine, url, maxResults);
  } finally {
    if (tabId != null) api.tabs.remove(tabId).catch(() => {});
  }
}

/** Extraction while the tab may be navigating (a solved check redirects): failure means "no results yet". */
async function safeRunSerpExtractorOnTab(tabId, engine, url, maxResults) {
  try {
    return await runSerpExtractorOnTab(tabId, engine, url, maxResults);
  } catch {
    return [];
  }
}

/**
 * Keep the check going until the engine lets us through. Each pass lets the page
 * click its verify control (once; the extractor guards against double clicks), then
 * reads results only when the check is gone or has stopped blocking them. Waiting
 * for it to clear matters: closing the tab mid-computation throws the work away and
 * the next search gets the same check again.
 */
async function waitForChallengeSearchResults(tabId, engine, url, maxResults, signal) {
  const deadline = Date.now() + SEARCH_CHALLENGE_WAIT_MS;
  let last = [];
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    await waitForSearchTab(tabId, Math.max(250, deadline - Date.now()), signal);
    const status = await tryPassSearchChallengeOnTab(tabId);
    if (status.requiresHuman) throw new Error(challengeFailureMessage(engine, status));
    const working = status.detected && status.autoSolving;
    if (!working) {
      last = await safeRunSerpExtractorOnTab(tabId, engine, url, maxResults);
      if (last.length) return last;
    }
    await sleep(Math.min(working ? 600 : 400, Math.max(0, deadline - Date.now())));
  }
  return safeRunSerpExtractorOnTab(tabId, engine, url, maxResults);
}
export async function fetchEngineFallbackResults(key, query, maxResults, signal = null) {
  // Server-rendered HTML fallback, used only when the render tier (scripting)
  // is unavailable. DuckDuckGo's html endpoint is the most reliable source.
  if (key === "duckduckgo") {
    const result = await fetchDuckDuckGoResults(query, maxResults, signal);
    if (!result.ok && result.error) throw new Error(result.error);
    return result.ok ? result.results : [];
  }
  return [];
}
export async function collectWebSearchInBackground(query, maxResults, settings = {}, signal, progress) {
  const limit = clampNumber(maxResults, 1, 12, 6);
  const order = resolveSearchEngineOrder(settings);
  const cacheKey = `${order.join(",")}|${limit}|${String(query || "").trim().toLowerCase()}`;
  const cached = WEB_SEARCH_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < WEB_SEARCH_CACHE_TTL_MS) {
    return cloneJson(cached.result);
  }

  const canRender = canRenderSearchTabs();
  const engineErrors = [];

  for (const key of order) {
    throwIfAborted(signal);
    const engine = resolveSearchEngine(key, settings);
    if (!engine) continue;
    try {
      let results = [];
      if (canRender) {
        results = await runSerpTabSearch(engine, query, limit, signal, progress);
      }
      if (!results.length) {
        results = await fetchEngineFallbackResults(key, query, limit, signal);
      }
      if (results.length) {
        const result = {
          ok: true,
          source: canRender ? `${key}_web_search` : `${key}_web_fetch`,
          query,
          url: engine.buildUrl(query),
          collectedAt: new Date().toISOString(),
          results,
          error: ""
        };
        WEB_SEARCH_CACHE.delete(cacheKey);
        WEB_SEARCH_CACHE.set(cacheKey, { at: Date.now(), result: cloneJson(result) });
        while (WEB_SEARCH_CACHE.size > WEB_SEARCH_CACHE_LIMIT) {
          WEB_SEARCH_CACHE.delete(WEB_SEARCH_CACHE.keys().next().value);
        }
        return result;
      }
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw error;
      const message = error?.message || `${engine.label || key} search failed.`;
      engineErrors.push({
        key,
        label: engine.label || key,
        message,
        isChallenge: isSearchChallengeError(message)
      });
    }
  }

  const allChallenges = engineErrors.length > 0 && engineErrors.every((entry) => entry.isChallenge);
  const errorSummary = engineErrors.length === 1
    ? engineErrors[0].message
    : engineErrors.length > 1
      ? engineErrors.map((entry) => `${entry.label}: ${entry.message}`).join(" | ")
      : "No web results were found.";

  return {
    ok: false,
    source: "web_search",
    query,
    url: "",
    collectedAt: new Date().toISOString(),
    results: [],
    challenge: allChallenges ? "unresolved" : undefined,
    error: errorSummary
  };
}

function isSearchChallengeError(message) {
  return /bot check|captcha|anomaly modal/i.test(String(message || ""));
}
export async function fetchDuckDuckGoResults(query, maxResults, signal = null) {
  const url = `https://duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("DuckDuckGo search timed out.")), DUCKDUCKGO_FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort(signal?.reason || new DOMException("Aborted", "AbortError"));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const response = await fetch(url, {
      headers: { Accept: "text/html" },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`DuckDuckGo request failed: ${response.status}`);
    const html = await response.text();
    const results = parseDuckDuckGoResults(html, maxResults);
    return {
      ok: results.length > 0,
      source: "duckduckgo_web_search",
      query,
      url,
      collectedAt: new Date().toISOString(),
      results,
      error: results.length > 0 ? "" : "No readable DuckDuckGo results were found."
    };
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error;
    return {
      ok: false,
      source: "duckduckgo_web_search",
      query,
      url,
      error: error.message || "DuckDuckGo search failed.",
      results: []
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener?.("abort", onAbort);
  }
}
export function parseDuckDuckGoResults(html, maxResults) {
  const rawHtml = String(html || "");
  if (/anomaly-modal|unfortunately,\s*bots\s*use\s*duckduckgo|\bbot[-_]?check\b/i.test(rawHtml)) {
    throw new Error("DuckDuckGo search failed: blocked by a bot check (anomaly modal).");
  }
  const results = [];
  const linkPattern = /<a\b([^>]+)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = linkPattern.exec(rawHtml)) && results.length < maxResults) {
    const attrs = match[1];
    const classMatch = attrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const classValue = classMatch?.[1] ?? classMatch?.[2] ?? "";
    if (!/\bresult__a\b/i.test(classValue)) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? "";
    if (!rawHref) continue;

    const start = match.index;
    const nextStart = rawHtml.indexOf("result__body", start + 1);
    const block = rawHtml.slice(start, nextStart > start ? nextStart : Math.min(rawHtml.length, start + 2500));
    const snippetMatch = block.match(/class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/a>/i)
      || block.match(/class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    const url = cleanSearchResultUrl(decodeHtml(rawHref));
    const title = stripHtml(match[2]);
    const snippet = snippetMatch ? cleanSearchSnippet(stripHtml(snippetMatch[1])).slice(0, 520) : "";
    if (!/^https?:\/\//i.test(url) || !title) continue;
    if (isLikelySearchNoiseUrl(url)) continue;
    results.push({ title, url, snippet });
  }
  return uniqueBy(results, (result) => normalizeSourceUrl(result.url)).slice(0, maxResults);
}

