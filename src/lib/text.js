
export function expandXShortUrls(text, links) {
  let output = String(text || "");
  for (const link of links ?? []) {
    if (!link.url || !link.expandedUrl) continue;
    output = output.split(link.url).join(link.expandedUrl);
  }
  return output.trim();
}
export function normalizePlainText(value) {
  return String(value || "")
    .replace(/\r/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
export function decodeCookieValue(value) {
  try {
    return decodeURIComponent(String(value || ""));
  } catch {
    return String(value || "");
  }
}
export function shortStatusText(value, maxLength = 72) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}...` : text;
}
const JUNK_ELEMENT_TOKENS = new Set([
  "cookie-banner", "cookie-consent", "cookie-notice", "cookie-bar", "cookie-popup",
  "cookie-modal", "cookies-banner", "gdpr-banner", "gdpr-consent", "consent-banner",
  "consent-modal", "onetrust-consent-sdk",
  "newsletter-signup", "newsletter-box", "newsletter-form", "newsletter-modal",
  "subscribe-box", "subscribe-banner", "signup-banner", "sign-up-banner",
  "social-share", "share-buttons", "share-links", "share-bar", "share-tools",
  "social-links", "social-buttons", "social-bar",
  "ad-slot", "ad-container", "ad-wrapper", "ad-banner", "ad-unit", "ad-box",
  "advert", "advertisement", "advertisements", "sponsored-content", "sponsored-post",
  "promo-banner", "breadcrumb", "breadcrumbs", "pagination", "pager",
  "related-posts", "related-articles", "related-links", "recommended-posts",
  "comments-section", "comment-section", "comments-list", "comment-form",
  "sidebar-widget", "sidebar-widgets", "app-download"
]);

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findTagCloseBracket(html, startIndex) {
  let quote = "";
  for (let i = startIndex + 1; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/** Find the closing index (after `</tagName>`) matching the opening `<tagName>` at `tagStartIndex`. */
export function findBalancedTagEnd(html, tagStartIndex, tagName) {
  const openClose = findTagCloseBracket(html, tagStartIndex);
  if (openClose === -1) return -1;
  if (html[openClose - 1] === "/") return openClose + 1;

  const tagRe = new RegExp(`<(\\/?)${escapeRegExp(tagName)}(?=[\\s/>])`, "gi");
  tagRe.lastIndex = openClose + 1;
  let depth = 1;
  let match;
  while ((match = tagRe.exec(html))) {
    const closeBracket = findTagCloseBracket(html, match.index);
    if (closeBracket === -1) return -1;
    tagRe.lastIndex = closeBracket + 1;
    if (match[1]) depth -= 1;
    else if (html[closeBracket - 1] !== "/") depth += 1;
    if (depth === 0) return closeBracket + 1;
  }
  return -1;
}

/** Extract all balanced `<tagName>...</tagName>` substrings whose opening tag matches `attrPredicate`. */
export function extractBalancedElements(html, tagName, attrPredicate = null) {
  const source = String(html || "");
  const results = [];
  const openRe = new RegExp(`<${escapeRegExp(tagName)}(?=[\\s/>])`, "gi");
  let match;
  while ((match = openRe.exec(source))) {
    const closeBracket = findTagCloseBracket(source, match.index);
    if (closeBracket === -1) break;
    const openTag = source.slice(match.index, closeBracket + 1);
    openRe.lastIndex = closeBracket + 1;
    if (attrPredicate && !attrPredicate(openTag)) continue;
    const end = findBalancedTagEnd(source, match.index, tagName);
    if (end !== -1) results.push(source.slice(match.index, end));
  }
  return results;
}

function findBalancedTagRanges(html, tagNames) {
  const ranges = [];
  const openRe = new RegExp(`<(${tagNames.map(escapeRegExp).join("|")})(?=[\\s/>])`, "gi");
  let match;
  while ((match = openRe.exec(html))) {
    const closeBracket = findTagCloseBracket(html, match.index);
    if (closeBracket === -1) break;
    const end = findBalancedTagEnd(html, match.index, match[1]);
    if (end !== -1) {
      ranges.push([match.index, end]);
      openRe.lastIndex = end;
    } else {
      openRe.lastIndex = closeBracket + 1;
    }
  }
  return ranges;
}

function stripBalancedTags(html, tagNames, shouldStrip = null) {
  const openRe = new RegExp(`<(${tagNames.map(escapeRegExp).join("|")})(?=[\\s/>])`, "gi");
  let out = "";
  let cursor = 0;
  let match;
  while ((match = openRe.exec(html))) {
    const start = match.index;
    const closeBracket = findTagCloseBracket(html, start);
    if (closeBracket === -1) break;
    const tagName = match[1];
    const openTag = html.slice(start, closeBracket + 1);
    if (shouldStrip && !shouldStrip(start, tagName, openTag)) {
      openRe.lastIndex = closeBracket + 1;
      continue;
    }
    const end = findBalancedTagEnd(html, start, tagName);
    if (end === -1) {
      openRe.lastIndex = closeBracket + 1;
      continue;
    }
    out += html.slice(cursor, start) + " ";
    cursor = end;
    openRe.lastIndex = end;
  }
  return cursor === 0 ? html : out + html.slice(cursor);
}

function hasJunkToken(openTag) {
  const classMatch = openTag.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const idMatch = openTag.match(/\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const raw = `${classMatch?.[1] ?? classMatch?.[2] ?? classMatch?.[3] ?? ""} ${idMatch?.[1] ?? idMatch?.[2] ?? idMatch?.[3] ?? ""}`;
  if (!raw.trim()) return false;
  return raw.trim().split(/\s+/).some((token) => JUNK_ELEMENT_TOKENS.has(token.toLowerCase().replace(/_/g, "-")));
}

function stripBalancedJunkClassElements(html) {
  const protectedTags = new Set(["html", "body", "main", "article"]);
  const openRe = /<([a-z0-9-]+)(?=[\s>])/gi;
  let out = "";
  let cursor = 0;
  let match;
  while ((match = openRe.exec(html))) {
    const start = match.index;
    const tagName = match[1].toLowerCase();
    const closeBracket = findTagCloseBracket(html, start);
    if (closeBracket === -1) break;
    const openTag = html.slice(start, closeBracket + 1);
    if (protectedTags.has(tagName) || !hasJunkToken(openTag)) {
      openRe.lastIndex = closeBracket + 1;
      continue;
    }
    const end = findBalancedTagEnd(html, start, match[1]);
    if (end === -1) {
      openRe.lastIndex = closeBracket + 1;
      continue;
    }
    out += html.slice(cursor, start) + " ";
    cursor = end;
    openRe.lastIndex = end;
  }
  return cursor === 0 ? html : out + html.slice(cursor);
}

export function removeJunkHtml(html) {
  let output = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ")
    .replace(/<canvas\b[\s\S]*?<\/canvas>/gi, " ")
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, " ");

  output = stripBalancedTags(output, ["nav", "footer", "form", "button", "aside"]);

  const preservedContainerRanges = findBalancedTagRanges(output, ["article", "main"]);
  output = stripBalancedTags(
    output,
    ["header"],
    (start) => !preservedContainerRanges.some(([rangeStart, rangeEnd]) => start > rangeStart && start < rangeEnd)
  );

  return stripBalancedJunkClassElements(output);
}
export function htmlToReadableText(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|main|h[1-6]|blockquote|pre|tr)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<td\b[^>]*>/gi, " ")
    .replace(/<\/td>/gi, " ")
    .replace(/<[^>]+>/g, " ");
}
export function cleanReadableText(value) {
  const seenLong = new Set();
  let previousKey = "";
  const lines = decodeHtml(String(value || ""))
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line && !isReadableJunkLine(line))
    .filter((line) => {
      const key = line.toLowerCase();
      if (key === previousKey) return false;
      previousKey = key;
      if (line.length > 45) {
        if (seenLong.has(key)) return false;
        seenLong.add(key);
      }
      return true;
    });
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
export function isReadableJunkLine(line) {
  const trimmed = String(line || "").trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed) return true;
  if (trimmed.length <= 2 && !/[a-z0-9]/i.test(trimmed)) return true;
  if (/^(sign in|sign up|log in|subscribe|newsletter|cookie settings|accept all|reject all|advertisement|sponsored|share|follow us|read more)$/i.test(lower)) return true;
  if (/^(facebook|twitter|x|instagram|linkedin|reddit|whatsapp|telegram|email)$/.test(lower)) return true;
  if (lower.includes("enable javascript")) return true;
  if (/\b(?:we use cookies|accept(?: all)? cookies|reject(?: all)? cookies|cookie preferences|manage cookies|cookie settings|uses cookies to)\b/i.test(lower) && lower.length < 220) return true;
  if (/^(?:privacy policy|terms of service|terms of use|cookie policy)\s*$/i.test(lower)) return true;
  return false;
}
export function cleanSearchSnippet(value) {
  return decodeHtml(String(value || "")
    .replace(/\b(?:Cached|Similar pages|Translate this page)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()).slice(0, 520);
}
export function stripHtml(value) {
  return decodeHtml(String(value || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim());
}
export function decodeHtml(value) {
  return String(value || "").replace(/&(#\d+|#x[0-9a-f]+|amp|quot|apos|lt|gt|nbsp);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#")) {
      const code = lower[1] === "x" ? parseInt(lower.slice(2), 16) : Number(lower.slice(1));
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return { amp: "&", quot: "\"", apos: "'", lt: "<", gt: ">", nbsp: " " }[lower] ?? match;
  });
}

