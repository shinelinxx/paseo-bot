/**
 * Zero-dependency Cloudflare Email Worker template for Paseo Bot (`POST /api/sensors/email`).
 *
 * Security & privacy design:
 * - Fail-closed: drops or rejects mail unless `ALLOWED_FORWARDERS`, `PASEO_EMAIL_WEBHOOK_URL`,
 *   and `PASEO_WEBHOOK_SECRET` are all configured.
 * - Strictly checks `message.from` against `ALLOWED_FORWARDERS` (supports exact match,
 *   Gmail SRS `+caf_=` forwarding envelopes, and `forwarding-noreply@google.com` confirmation emails).
 * - Extracts only text metadata + bounded plain-text snippet (<= 1200 chars), ignoring all attachments.
 * - Never logs secrets or full raw email bodies.
 */

const MAX_RAW_READ_BYTES = 192 * 1024;
const MAX_SNIPPET_CHARS = 1200;
const WEBHOOK_TIMEOUT_MS = 8000;

/**
 * Normalize an email address or RFC 5322 `Name <addr@example.com>` header to lowercase bare email.
 */
export function normalizeEmailAddress(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  const angle = /<([^<>@\s]+@[^<>@\s]+)>/.exec(text);
  const candidate = (angle ? angle[1] : text).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate) ? candidate : "";
}

/**
 * Check whether an inbound envelope `from` address is authorized by `ALLOWED_FORWARDERS`.
 * Supports:
 * - Exact match (`you@gmail.com`)
 * - Gmail SRS auto-forwarding envelope (`you+caf_=dest=example.com@gmail.com`)
 * - Google forwarding confirmation sender (`forwarding-noreply@google.com`)
 */
export function isAllowedForwarder(envelopeFrom, allowedListRaw) {
  const fromAddr = normalizeEmailAddress(envelopeFrom);
  if (!fromAddr) return false;

  const allowedEntries = String(allowedListRaw ?? "")
    .split(/[\s,;]+/)
    .map((item) => normalizeEmailAddress(item))
    .filter(Boolean);

  if (allowedEntries.length === 0) {
    // Fail-closed: never accept mail without an explicit allowlist
    return false;
  }

  if (fromAddr === "forwarding-noreply@google.com") {
    return true;
  }

  for (const allowed of allowedEntries) {
    if (fromAddr === allowed) return true;
    const atIdx = allowed.indexOf("@");
    if (atIdx > 0) {
      const local = allowed.slice(0, atIdx);
      const domain = allowed.slice(atIdx + 1);
      // Gmail auto-forwarding SRS format: <local>+caf_=<encoded>@<domain>
      if (fromAddr.endsWith(`@${domain}`) && fromAddr.startsWith(`${local}+caf_=`)) {
        return true;
      }
    }
  }

  return false;
}

function decodeQuotedPrintable(input) {
  const unfolded = input.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    if (
      unfolded[i] === "=" &&
      i + 2 < unfolded.length &&
      /^[0-9a-fA-F]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
  } catch {
    return unfolded;
  }
}

function decodeBase64Utf8(input) {
  try {
    const clean = input.replace(/\s+/g, "");
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return "";
  }
}

export function decodeRfc2047(headerValue) {
  const raw = String(headerValue ?? "").trim();
  if (!raw || !raw.includes("=?")) return raw;
  return raw.replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]+)\?=/g,
    (_match, _charset, encoding, payload) => {
      if (encoding.toLowerCase() === "b") {
        return decodeBase64Utf8(payload) || payload;
      }
      return decodeQuotedPrintable(payload.replace(/_/g, " "));
    },
  );
}

function stripHtmlTags(html) {
  return String(html ?? "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function decodeBodyPart(partHeaders, partBody) {
  const encMatch = /^content-transfer-encoding:\s*([^\r\n;]+)/im.exec(partHeaders);
  const enc = (encMatch ? encMatch[1] : "").trim().toLowerCase();
  if (enc === "base64") {
    return decodeBase64Utf8(partBody);
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintable(partBody);
  }
  return partBody;
}

/**
 * Lightweight zero-dependency MIME text extractor.
 * Prefers `text/plain`, falls back to stripped `text/html`, and skips attachments/binaries.
 */
export function extractPlainTextSnippet(rawEmailText, maxChars = MAX_SNIPPET_CHARS) {
  const raw = String(rawEmailText ?? "");
  const sepIdx = raw.indexOf("\r\n\r\n");
  const lfSepIdx = sepIdx >= 0 ? sepIdx : raw.indexOf("\n\n");
  if (lfSepIdx < 0) return "";

  const topHeaders = raw.slice(0, lfSepIdx);
  const body = raw.slice(lfSepIdx + (sepIdx >= 0 ? 4 : 2));
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(topHeaders);

  let plainCandidate = "";
  let htmlCandidate = "";

  if (boundaryMatch) {
    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const parts = body.split(`--${boundary}`);
    for (const part of parts) {
      if (!part || part.startsWith("--")) continue;
      const pSep = part.indexOf("\r\n\r\n");
      const pLfSep = pSep >= 0 ? pSep : part.indexOf("\n\n");
      if (pLfSep < 0) continue;
      const pHeaders = part.slice(0, pLfSep);
      const pBody = part.slice(pLfSep + (pSep >= 0 ? 4 : 2));
      if (/^content-disposition:\s*attachment/im.test(pHeaders)) continue;

      const ctMatch = /^content-type:\s*([^;\r\n]+)/im.exec(pHeaders);
      const ct = (ctMatch ? ctMatch[1] : "text/plain").trim().toLowerCase();

      if (ct.startsWith("multipart/")) {
        const nested = extractPlainTextSnippet(`${pHeaders}\r\n\r\n${pBody}`, maxChars);
        if (nested && !plainCandidate) plainCandidate = nested;
        continue;
      }
      if (ct === "text/plain" && !plainCandidate) {
        plainCandidate = decodeBodyPart(pHeaders, pBody);
      } else if (ct === "text/html" && !htmlCandidate) {
        htmlCandidate = stripHtmlTags(decodeBodyPart(pHeaders, pBody));
      }
    }
  } else {
    const ctMatch = /^content-type:\s*([^;\r\n]+)/im.exec(topHeaders);
    const ct = (ctMatch ? ctMatch[1] : "text/plain").trim().toLowerCase();
    if (ct === "text/html") {
      htmlCandidate = stripHtmlTags(decodeBodyPart(topHeaders, body));
    } else if (ct.startsWith("text/")) {
      plainCandidate = decodeBodyPart(topHeaders, body);
    }
  }

  const chosen = (plainCandidate || htmlCandidate || "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return chosen.slice(0, maxChars);
}

async function readBoundedStream(readable, maxBytes = MAX_RAW_READ_BYTES) {
  const reader = readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

export default {
  async email(message, env, _ctx) {
    const webhookUrl = String(env.PASEO_EMAIL_WEBHOOK_URL ?? "").trim();
    const webhookSecret = String(env.PASEO_WEBHOOK_SECRET ?? "").trim();
    const allowedForwarders = String(env.ALLOWED_FORWARDERS ?? "").trim();
    const sensorId = String(env.PASEO_SENSOR_ID ?? "sensor_gmail").trim() || "sensor_gmail";

    if (!webhookUrl || !webhookSecret || !allowedForwarders) {
      console.error("[paseo-email-worker] Misconfigured env (fail-closed): missing required variables");
      return;
    }

    if (!isAllowedForwarder(message.from, allowedForwarders)) {
      console.warn(
        JSON.stringify({
          event: "email_rejected_unlisted_forwarder",
          fromDomain: normalizeEmailAddress(message.from).split("@")[1] || "unknown",
        }),
      );
      return;
    }

    const rawText = await readBoundedStream(message.raw, MAX_RAW_READ_BYTES);
    const subject = decodeRfc2047(message.headers.get("subject") || "");
    const headerFrom = decodeRfc2047(message.headers.get("from") || message.from || "");
    const messageId = (message.headers.get("message-id") || "").trim();
    const date = (message.headers.get("date") || new Date().toISOString()).trim();
    const snippet = extractPlainTextSnippet(rawText, MAX_SNIPPET_CHARS);

    const payload = {
      sensorId,
      ...(messageId ? { id: messageId } : {}),
      from: headerFrom,
      to: String(message.to || ""),
      subject,
      snippet,
      date,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const resp = await fetch(webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${webhookSecret}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!resp.ok) {
        console.error(
          JSON.stringify({
            event: "paseo_webhook_non_2xx",
            status: resp.status,
            sensorId,
          }),
        );
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "paseo_webhook_fetch_error",
          sensorId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      clearTimeout(timer);
    }
  },
};
