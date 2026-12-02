import dns from "node:dns/promises";
import net from "node:net";

export type WebpageReadStatus =
  | "ok"
  | "captcha_blocked"
  | "deleted"
  | "login_required"
  | "ssrf_blocked"
  | "http_error"
  | "network_error"
  | "invalid_url";

export type WebpageSourceType = "wechat_mp" | "xiaohongshu" | "generic";

export interface WebpageReadResult {
  ok: boolean;
  status: WebpageReadStatus;
  url: string;
  finalUrl?: string;
  sourceType: WebpageSourceType;
  recommendedStrategy?: "direct_http" | "paseo_browser";
  title?: string;
  author?: string;
  publishedAt?: string;
  description?: string;
  content?: string;
  contentLength?: number;
  truncated?: boolean;
  imageCount?: number;
  imageHeavy?: boolean;
  message: string;
}

export interface ReadWebpageOptions {
  maxChars?: number;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  fetchImpl?: typeof fetch;
  dnsLookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export const DEFAULT_WEBPAGE_MAX_CHARS = 12_000;
export const DEFAULT_WEBPAGE_TIMEOUT_MS = 15_000;
export const DEFAULT_WEBPAGE_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_WEBPAGE_MAX_REDIRECTS = 5;

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const WECHAT_CAPTCHA_RE =
  /wappoc_appmsgcaptcha|secitptpage|环境异常|验证后即可继续访问|请在微信客户端打开链接/i;
const WECHAT_DELETED_RE =
  /该内容已被发布者删除|此内容因违规无法查看|该公众号已被屏蔽|此内容发送失败无法查看|该内容暂时无法查看/i;

function isXiaohongshuHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "xiaohongshu.com" ||
    h.endsWith(".xiaohongshu.com") ||
    h === "xhslink.com" ||
    h.endsWith(".xhslink.com")
  );
}

function isWeChatMpHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "mp.weixin.qq.com";
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip) return true;

  const ipVer = net.isIP(ip);
  if (ipVer === 4) {
    return isPrivateIpv4(ip);
  }
  if (ipVer === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA fc00::/7
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
      return true; // Link-local fe80::/10
    }
    if (ip.startsWith("ff")) return true; // Multicast
    const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (v4Mapped) {
      return isPrivateIpv4(v4Mapped[1]);
    }
    return false;
  }
  return true;
}

export function validatePublicWebUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; status: "invalid_url" | "ssrf_blocked"; reason: string } {
  const clean = (rawUrl ?? "").trim();
  if (!clean) {
    return { ok: false, status: "invalid_url", reason: "URL is empty." };
  }
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return { ok: false, status: "invalid_url", reason: "Invalid URL syntax." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      status: "ssrf_blocked",
      reason: `Unsupported URL protocol "${parsed.protocol}"; only http/https are allowed.`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      status: "ssrf_blocked",
      reason: "URLs containing embedded credentials are blocked.",
    };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) {
    return { ok: false, status: "invalid_url", reason: "Missing hostname." };
  }
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".lan")
  ) {
    return {
      ok: false,
      status: "ssrf_blocked",
      reason: `Local/internal hostname "${hostname}" is blocked.`,
    };
  }
  const bareHost = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bareHost) !== 0) {
    if (isPrivateOrReservedIp(bareHost)) {
      return {
        ok: false,
        status: "ssrf_blocked",
        reason: `Private or reserved IP "${bareHost}" is blocked.`,
      };
    }
  }
  return { ok: true, url: parsed };
}

async function assertHostResolvesPublic(
  hostname: string,
  dnsLookupImpl?: ReadWebpageOptions["dnsLookupImpl"],
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const bareHost = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bareHost) !== 0) {
    return isPrivateOrReservedIp(bareHost)
      ? { ok: false, reason: `Private or reserved IP "${bareHost}" is blocked.` }
      : { ok: true };
  }
  try {
    const records = dnsLookupImpl
      ? await dnsLookupImpl(bareHost)
      : await dns.lookup(bareHost, { all: true });
    if (!records || records.length === 0) {
      return { ok: false, reason: `DNS returned no records for "${bareHost}".` };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return {
          ok: false,
          reason: `Hostname "${bareHost}" resolves to private/reserved IP "${rec.address}".`,
        };
      }
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: `DNS resolution failed for "${bareHost}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function decodeHtmlEntities(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&hellip;/gi, "…")
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&lsquo;|&rsquo;/gi, "'");
}

function htmlToCleanText(html: string): string {
  if (!html) return "";
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)>/gi, "\n")
    .replace(/<(li)\b[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(cleaned)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extract the full inner HTML of an element by `id="..."` using a balanced tag depth stack,
 * avoiding premature truncation on nested `<div>` containers inside WeChat `#js_content`.
 */
export function extractBalancedElementInnerHtml(html: string, idAttr: string): string | null {
  const escapedId = idAttr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const openRe = new RegExp(`<([a-zA-Z0-9]+)\\b[^>]*\\bid\\s*=\\s*["']${escapedId}["'][^>]*>`, "i");
  const openMatch = openRe.exec(html);
  if (!openMatch) return null;

  const tagName = openMatch[1].toLowerCase();
  const contentStart = openMatch.index + openMatch[0].length;
  const tagTokenRe = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, "gi");
  tagTokenRe.lastIndex = contentStart;

  let depth = 1;
  let token: RegExpExecArray | null;
  while ((token = tagTokenRe.exec(html)) !== null) {
    const full = token[0];
    const isClosing = Boolean(token[1]);
    const isSelfClosing = !isClosing && /\/\s*>$/.test(full);
    if (isSelfClosing) continue;
    if (isClosing) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(contentStart, token.index);
      }
    } else {
      depth += 1;
    }
  }
  return html.slice(contentStart);
}

function extractMetaContent(html: string, attrName: "property" | "name", attrValue: string): string {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const reA = new RegExp(
    `<meta\\b[^>]*\\b${attrName}\\s*=\\s*["']${escaped}["'][^>]*\\bcontent\\s*=\\s*["']([^"']*)["'][^>]*>`,
    "i",
  );
  const matchA = reA.exec(html);
  if (matchA?.[1]) return decodeHtmlEntities(matchA[1]).trim();

  const reB = new RegExp(
    `<meta\\b[^>]*\\bcontent\\s*=\\s*["']([^"']*)["'][^>]*\\b${attrName}\\s*=\\s*["']${escaped}["'][^>]*>`,
    "i",
  );
  const matchB = reB.exec(html);
  return matchB?.[1] ? decodeHtmlEntities(matchB[1]).trim() : "";
}

function truncateContent(text: string, maxChars: number): { content: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { content: text, truncated: false };
  }
  return {
    content: `${text.slice(0, maxChars).trimEnd()}\n\n[正文已截断，仅保留前 ${maxChars} 字]`,
    truncated: true,
  };
}

export function parseWeChatArticleHtml(
  html: string,
  url: string,
  opts?: { maxChars?: number; finalUrl?: string },
): WebpageReadResult {
  const maxChars = Math.max(500, Math.min(40_000, opts?.maxChars ?? DEFAULT_WEBPAGE_MAX_CHARS));
  const finalUrl = opts?.finalUrl || url;

  if (WECHAT_CAPTCHA_RE.test(html)) {
    return {
      ok: false,
      status: "captcha_blocked",
      url,
      finalUrl,
      sourceType: "wechat_mp",
      recommendedStrategy: "paseo_browser",
      message:
        "微信文章触发了访问验证/环境异常拦截，已遵守合规红线立即停止（未绕过验证码，未重试）。请如实告知用户当前链接需要手动验证，或请用户在微信/浏览器打开后粘贴要点。",
    };
  }

  if (WECHAT_DELETED_RE.test(html)) {
    return {
      ok: false,
      status: "deleted",
      url,
      finalUrl,
      sourceType: "wechat_mp",
      message: "该微信公众号文章已被发布者删除、违规下架或暂不可查看。",
    };
  }

  const title =
    extractMetaContent(html, "property", "og:title") ||
    decodeHtmlEntities(/var\s+msg_title\s*=\s*['"]([^'"]*)['"]/i.exec(html)?.[1] ?? "").trim() ||
    htmlToCleanText(extractBalancedElementInnerHtml(html, "activity-name") ?? "").trim();

  const author =
    extractMetaContent(html, "name", "author") ||
    decodeHtmlEntities(/var\s+nickname\s*=\s*htmlDecode\(["']([^"']*)["']\)/i.exec(html)?.[1] ?? "").trim() ||
    htmlToCleanText(extractBalancedElementInnerHtml(html, "js_name") ?? "").trim();

  const description =
    extractMetaContent(html, "property", "og:description") ||
    decodeHtmlEntities(/var\s+msg_desc\s*=\s*htmlDecode\(["']([^"']*)["']\)/i.exec(html)?.[1] ?? "").trim();

  const ctMatch =
    /var\s+ct\s*=\s*["'](\d{9,12})["']/i.exec(html) ||
    /create_time\s*:\s*JsDecode\(['"](\d{9,12})['"]\)/i.exec(html);
  const publishedAt = ctMatch ? new Date(Number(ctMatch[1]) * 1000).toISOString() : undefined;

  const jsContentHtml = extractBalancedElementInnerHtml(html, "js_content") ?? "";
  let bodyText = htmlToCleanText(jsContentHtml);

  const imgMatches = jsContentHtml.match(/data-src=["']https?:\/\/mmbiz\.qpic\.cn/gi) ?? [];
  const hasPictureList = /picture_page_info_list/i.test(html);
  const imageCount = imgMatches.length;

  // Fallback for image-only posters or WeChat "小绿书" (picture posts) where #js_content has minimal text
  let imageHeavy = false;
  if (bodyText.length < 40) {
    const contentNoEncode =
      /var\s+content_noencode\s*=\s*JsDecode\(['"]([^'"]*)['"]\)/i.exec(html)?.[1] ?? "";
    const decodedNoEncode = decodeHtmlEntities(
      contentNoEncode.replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(Number.parseInt(h, 16))),
    ).trim();
    if (decodedNoEncode.length > bodyText.length) {
      bodyText = decodedNoEncode;
    }
    if (bodyText.length < 40 && description) {
      bodyText = description;
    }
    if (imageCount > 0 || hasPictureList || bodyText.length < 80) {
      imageHeavy = true;
    }
  }

  if (!title && !bodyText) {
    return {
      ok: false,
      status: "http_error",
      url,
      finalUrl,
      sourceType: "wechat_mp",
      message: "未能从该微信页面提取到文章标题或正文，可能为非公开页面、需登录或页面结构异常。",
    };
  }

  const { content, truncated } = truncateContent(bodyText, maxChars);
  const headerLines = [
    title ? `标题：${title}` : "",
    author ? `公众号：${author}` : "",
    publishedAt ? `发布时间：${publishedAt}` : "",
    imageHeavy
      ? `提示：该篇公众号文章以图片/海报为主（检测到 ${imageCount} 张正文配图），纯文本信息有限。`
      : "",
  ].filter(Boolean);

  return {
    ok: true,
    status: "ok",
    url,
    finalUrl,
    sourceType: "wechat_mp",
    recommendedStrategy: "direct_http",
    title: title || undefined,
    author: author || undefined,
    publishedAt,
    description: description || undefined,
    content,
    contentLength: bodyText.length,
    truncated,
    imageCount,
    imageHeavy,
    message: [...headerLines, "", content].join("\n").trim(),
  };
}

export function parseGenericWebpageHtml(
  html: string,
  url: string,
  opts?: { maxChars?: number; finalUrl?: string },
): WebpageReadResult {
  const maxChars = Math.max(500, Math.min(40_000, opts?.maxChars ?? DEFAULT_WEBPAGE_MAX_CHARS));
  const finalUrl = opts?.finalUrl || url;

  const title =
    extractMetaContent(html, "property", "og:title") ||
    decodeHtmlEntities(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").trim();
  const description =
    extractMetaContent(html, "property", "og:description") ||
    extractMetaContent(html, "name", "description");

  const strippedChrome = html
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(strippedChrome);
  const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(strippedChrome);
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(strippedChrome);
  const targetHtml = articleMatch?.[1] || mainMatch?.[1] || bodyMatch?.[1] || strippedChrome;

  let bodyText = htmlToCleanText(targetHtml);
  if (!bodyText && description) {
    bodyText = description;
  }

  const { content, truncated } = truncateContent(bodyText, maxChars);
  const headerLines = [
    title ? `标题：${title}` : "",
    description && !content.includes(description) ? `摘要：${description}` : "",
  ].filter(Boolean);

  return {
    ok: true,
    status: "ok",
    url,
    finalUrl,
    sourceType: "generic",
    recommendedStrategy: "direct_http",
    title: title || undefined,
    description: description || undefined,
    content,
    contentLength: bodyText.length,
    truncated,
    message: [...headerLines, "", content].join("\n").trim(),
  };
}

async function readResponseTextWithLimit(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const txt = await res.text();
    return txt.length > maxBytes ? txt.slice(0, maxBytes) : txt;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = Math.max(0, maxBytes - total);
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function readWebpage(
  rawUrl: string,
  opts?: ReadWebpageOptions,
): Promise<WebpageReadResult> {
  const validated = validatePublicWebUrl(rawUrl);
  if (!validated.ok) {
    return {
      ok: false,
      status: validated.status,
      url: rawUrl,
      sourceType: "generic",
      message: `无法读取该链接（${validated.status}）：${validated.reason}`,
    };
  }

  const initialUrl = validated.url;
  if (isXiaohongshuHost(initialUrl.hostname)) {
    return {
      ok: false,
      status: "login_required",
      url: rawUrl,
      finalUrl: initialUrl.toString(),
      sourceType: "xiaohongshu",
      recommendedStrategy: "paseo_browser",
      message:
        "小红书页面受登录态与反爬保护，禁止使用直连 HTTP 绕过。请改用 Paseo 浏览器工具（`browser_new_tab` 打开该链接 → `browser_snapshot` 读取可见内容 → 读完 `browser_close_tab`）复用本机真实登录态直读；若页面显示登录弹窗或二维码，请立即停止并如实请用户扫码登录一次后再继续。",
    };
  }

  const fetchImpl = opts?.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1_000, Math.min(30_000, opts?.timeoutMs ?? DEFAULT_WEBPAGE_TIMEOUT_MS));
  const maxBytes = Math.max(64 * 1024, Math.min(16 * 1024 * 1024, opts?.maxBytes ?? DEFAULT_WEBPAGE_MAX_BYTES));
  const maxRedirects = Math.max(0, Math.min(10, opts?.maxRedirects ?? DEFAULT_WEBPAGE_MAX_REDIRECTS));

  let currentUrl = initialUrl;
  let res: Response | null = null;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (isXiaohongshuHost(currentUrl.hostname)) {
      return {
        ok: false,
        status: "login_required",
        url: rawUrl,
        finalUrl: currentUrl.toString(),
        sourceType: "xiaohongshu",
        recommendedStrategy: "paseo_browser",
        message:
          "该短链已跳转到小红书页面（受登录态保护），请改用 Paseo 浏览器工具（`browser_new_tab` → `browser_snapshot` → `browser_close_tab`）复用本机真实登录态直读；若遇到登录墙请诚实请用户扫码登录一次。",
      };
    }

    const dnsCheck = await assertHostResolvesPublic(currentUrl.hostname, opts?.dnsLookupImpl);
    if (!dnsCheck.ok) {
      return {
        ok: false,
        status: "ssrf_blocked",
        url: rawUrl,
        finalUrl: currentUrl.toString(),
        sourceType: isWeChatMpHost(currentUrl.hostname) ? "wechat_mp" : "generic",
        message: `已拦截不安全目标地址（ssrf_blocked）：${dnsCheck.reason}`,
      };
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      res = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        signal: ctrl.signal,
      });
    } catch (err) {
      return {
        ok: false,
        status: "network_error",
        url: rawUrl,
        finalUrl: currentUrl.toString(),
        sourceType: isWeChatMpHost(currentUrl.hostname) ? "wechat_mp" : "generic",
        message: `读取网页超时或网络异常：${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location")?.trim();
      if (!location) break;
      if (hop === maxRedirects) {
        return {
          ok: false,
          status: "http_error",
          url: rawUrl,
          finalUrl: currentUrl.toString(),
          sourceType: "generic",
          message: `重定向次数超过上限（${maxRedirects}）。`,
        };
      }
      let nextUrlStr: string;
      try {
        nextUrlStr = new URL(location, currentUrl).toString();
      } catch {
        return {
          ok: false,
          status: "invalid_url",
          url: rawUrl,
          sourceType: "generic",
          message: "重定向目标 URL 无效。",
        };
      }
      const nextValidated = validatePublicWebUrl(nextUrlStr);
      if (!nextValidated.ok) {
        return {
          ok: false,
          status: nextValidated.status,
          url: rawUrl,
          finalUrl: nextUrlStr,
          sourceType: "generic",
          message: `重定向目标被拦截（${nextValidated.status}）：${nextValidated.reason}`,
        };
      }
      currentUrl = nextValidated.url;
      continue;
    }

    break;
  }

  if (!res) {
    return {
      ok: false,
      status: "network_error",
      url: rawUrl,
      sourceType: "generic",
      message: "未收到 HTTP 响应。",
    };
  }

  const finalUrlStr = currentUrl.toString();
  const sourceType: WebpageSourceType = isWeChatMpHost(currentUrl.hostname)
    ? "wechat_mp"
    : "generic";

  if (!res.ok) {
    return {
      ok: false,
      status: "http_error",
      url: rawUrl,
      finalUrl: finalUrlStr,
      sourceType,
      message: `目标页面返回 HTTP ${res.status}，无法读取内容。`,
    };
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const rawBody = await readResponseTextWithLimit(res, maxBytes);

  if (sourceType === "wechat_mp") {
    return parseWeChatArticleHtml(rawBody, rawUrl, {
      maxChars: opts?.maxChars,
      finalUrl: finalUrlStr,
    });
  }

  if (contentType.includes("text/plain") || contentType.includes("application/json")) {
    const maxChars = Math.max(500, Math.min(40_000, opts?.maxChars ?? DEFAULT_WEBPAGE_MAX_CHARS));
    const { content, truncated } = truncateContent(rawBody.trim(), maxChars);
    return {
      ok: true,
      status: "ok",
      url: rawUrl,
      finalUrl: finalUrlStr,
      sourceType: "generic",
      recommendedStrategy: "direct_http",
      content,
      contentLength: rawBody.length,
      truncated,
      message: content,
    };
  }

  return parseGenericWebpageHtml(rawBody, rawUrl, {
    maxChars: opts?.maxChars,
    finalUrl: finalUrlStr,
  });
}
