import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const DEFAULT_APPROVAL_LINK_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_APPROVAL_NONCE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_APPROVAL_RATE_LIMIT_MAX = 60;
export const DEFAULT_APPROVAL_RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const MAX_PERSISTED_APPROVAL_LINKS = 300;

export interface ApprovalMagicLinkOption {
  id: string;
  label: string;
  description: string;
  recommended?: boolean;
}

export type ApprovalMagicLinkStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "decided"
  | "superseded";

export interface ApprovalMagicLinkRecord {
  token: string;
  itemId: string;
  kind: "approval" | "decision" | "permission";
  shortCode: string;
  title: string;
  sourceGroup: string;
  riskLevel: "low" | "medium" | "high";
  summary: string;
  details?: string;
  options: ApprovalMagicLinkOption[];
  agentId?: string;
  approvalId?: string;
  originChannel: string;
  status: ApprovalMagicLinkStatus;
  decisionText?: string;
  decisionNote?: string;
  decidedAt?: string;
  createdAt: string;
  expiresAt: string;
  supersededByToken?: string;
}

interface PersistedApprovalLinksFile {
  version: 1;
  links: ApprovalMagicLinkRecord[];
}

export function normalizeApprovalPublicBaseUrl(raw?: string | null): string {
  const clean = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  try {
    const u = new URL(clean);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function buildApprovalMagicLinkUrl(baseUrl: string, token: string): string {
  const norm = normalizeApprovalPublicBaseUrl(baseUrl);
  if (!norm || !token) return "";
  return `${norm}/a/${encodeURIComponent(token)}`;
}

export function extractApprovalTokenFromText(text?: string | null): string | undefined {
  if (!text) return undefined;
  const m = /\/a\/([A-Za-z0-9_-]{20,128})/u.exec(text);
  return m?.[1];
}

export function isApprovalLinkRenewRequest(text?: string | null): boolean {
  const clean = String(text ?? "").trim();
  if (!clean) return false;
  // Strip leading "[引用：...]" quote prefix so we inspect the user's actual request
  const withoutQuote = clean.replace(/^\[引用[：:][^\]]*\]\s*/u, "").trim();
  if (!withoutQuote) return false;
  return /(?:重新生成(?:审批)?链接|重发(?:审批)?链接|重新发(?:个|一条)?链接|刷新(?:审批)?链接|续期|换个新链接|链接过期了|过期了.*?(?:重发|重新生成|续期|新链接)|新(?:审批)?链接)/iu.test(
    withoutQuote,
  );
}

export function parseStructuredDecisionOptions(
  rawOptionLines: readonly string[],
): ApprovalMagicLinkOption[] {
  const out: ApprovalMagicLinkOption[] = [];
  const usedIds = new Set<string>();
  for (let i = 0; i < rawOptionLines.length; i += 1) {
    const raw = rawOptionLines[i].replace(/^[·•\-*]\s*/, "").trim();
    if (!raw) continue;
    const m =
      /^(?:(?:方案|选项|策略|方向|路径|版本|Option)\s*([A-Za-z1-9一二三四])|([A-D])[.、:：）)])(?:\s*[（(]([^）)]{1,48})[）)])?\s*[：:\-]?\s*(.*)$/iu.exec(
        raw,
      );
    const id = (m?.[1] || m?.[2] || String.fromCharCode(65 + i)).toUpperCase();
    const tag = (m?.[3] || "").trim();
    const recommended = /推荐|recommended|首选/iu.test(tag || raw);
    const body = (m?.[4] || (m ? "" : raw)).trim();
    const subtitleFromTag = tag
      .replace(/^(?:推荐|备选|首选|recommended)\s*[·•:：\-—/|,，]?\s*/iu, "")
      .trim();
    const labelBase = m?.[1] ? `方案 ${id}` : m?.[2] ? `选项 ${id}` : `方案 ${id}`;
    const shortTag = tag.length <= 16 ? tag : "";
    const label = recommended ? `${labelBase}（推荐）` : shortTag ? `${labelBase}（${shortTag}）` : labelBase;
    const description =
      body && subtitleFromTag && !body.includes(subtitleFromTag)
        ? `${subtitleFromTag}：${body}`
        : body || subtitleFromTag || tag || label;
    if (usedIds.has(id)) continue;
    usedIds.add(id);
    out.push({
      id,
      label,
      description,
      ...(recommended ? { recommended: true } : {}),
    });
  }
  return out;
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly nowProvider: () => number;

  constructor(opts?: {
    maxRequests?: number;
    windowMs?: number;
    nowProvider?: () => number;
  }) {
    this.maxRequests = Math.max(1, opts?.maxRequests ?? DEFAULT_APPROVAL_RATE_LIMIT_MAX);
    this.windowMs = Math.max(1000, opts?.windowMs ?? DEFAULT_APPROVAL_RATE_LIMIT_WINDOW_MS);
    this.nowProvider = opts?.nowProvider ?? (() => Date.now());
  }

  allow(ip: string): { allowed: boolean; retryAfterSec?: number } {
    const key = (ip || "unknown").trim();
    const now = this.nowProvider();
    const cutoff = now - this.windowMs;
    const prev = this.hits.get(key) ?? [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequests) {
      this.hits.set(key, recent);
      const oldest = recent[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    recent.push(now);
    this.hits.set(key, recent);
    // Occasional map cleanup to avoid unbounded IP key growth
    if (this.hits.size > 1000) {
      for (const [k, list] of this.hits.entries()) {
        if (list.length === 0 || list[list.length - 1] <= cutoff) {
          this.hits.delete(k);
        }
      }
    }
    return { allowed: true };
  }
}

export class ApprovalLinkStore {
  private readonly filePath: string;
  private readonly ttlMs: number;
  private readonly nonceTtlMs: number;
  private readonly nowProvider: () => number;
  private loaded = false;
  private links = new Map<string, ApprovalMagicLinkRecord>();
  private nonces = new Map<string, { token: string; expiresAtMs: number }>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    filePath: string,
    opts?: {
      ttlMs?: number;
      nonceTtlMs?: number;
      nowProvider?: () => number;
    },
  ) {
    this.filePath = filePath;
    this.ttlMs = opts?.ttlMs ?? DEFAULT_APPROVAL_LINK_TTL_MS;
    this.nonceTtlMs = opts?.nonceTtlMs ?? DEFAULT_APPROVAL_NONCE_TTL_MS;
    this.nowProvider = opts?.nowProvider ?? (() => Date.now());
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedApprovalLinksFile>;
      if (Array.isArray(parsed.links)) {
        for (const rec of parsed.links) {
          if (rec && typeof rec.token === "string" && rec.token.length >= 20) {
            this.links.set(rec.token, rec);
          }
        }
      }
    } catch {
      // Fresh store
    }
    this.loaded = true;
  }

  private schedulePersist(): Promise<void> {
    const task = this.writeChain.then(async () => {
      const all = [...this.links.values()];
      all.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      const trimmed = all.slice(0, MAX_PERSISTED_APPROVAL_LINKS);
      if (trimmed.length < all.length) {
        this.links.clear();
        for (const rec of trimmed) this.links.set(rec.token, rec);
      }
      const payload: PersistedApprovalLinksFile = { version: 1, links: trimmed };
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmpPath, this.filePath);
    });
    this.writeChain = task.catch(() => undefined);
    return task;
  }

  async createLink(input: {
    itemId: string;
    kind: "approval" | "decision" | "permission";
    shortCode: string;
    title: string;
    sourceGroup: string;
    riskLevel?: "low" | "medium" | "high";
    summary: string;
    details?: string;
    options?: ApprovalMagicLinkOption[];
    agentId?: string;
    approvalId?: string;
    originChannel: string;
  }): Promise<ApprovalMagicLinkRecord> {
    await this.load();
    const nowMs = this.nowProvider();
    const token = crypto.randomBytes(32).toString("base64url");
    const rec: ApprovalMagicLinkRecord = {
      token,
      itemId: input.itemId,
      kind: input.kind,
      shortCode: input.shortCode,
      title: input.title,
      sourceGroup: input.sourceGroup,
      riskLevel: input.riskLevel ?? "medium",
      summary: input.summary,
      ...(input.details ? { details: input.details } : {}),
      options: input.options ?? [],
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      originChannel: input.originChannel,
      status: "pending",
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.ttlMs).toISOString(),
    };
    this.links.set(token, rec);
    await this.schedulePersist();
    return rec;
  }

  async getByToken(token: string): Promise<ApprovalMagicLinkRecord | undefined> {
    await this.load();
    return this.links.get(token);
  }

  isExpired(rec: ApprovalMagicLinkRecord): boolean {
    const expMs = Date.parse(rec.expiresAt);
    if (!Number.isFinite(expMs)) return true;
    return this.nowProvider() > expMs;
  }

  issueNonce(token: string): string {
    const nowMs = this.nowProvider();
    // Prune stale nonces opportunistically
    if (this.nonces.size > 200) {
      for (const [k, v] of this.nonces.entries()) {
        if (v.expiresAtMs <= nowMs) this.nonces.delete(k);
      }
    }
    const nonce = crypto.randomBytes(16).toString("base64url");
    this.nonces.set(nonce, { token, expiresAtMs: nowMs + this.nonceTtlMs });
    return nonce;
  }

  verifyAndConsumeNonce(token: string, nonce: string | undefined): boolean {
    const cleanNonce = String(nonce ?? "").trim();
    if (!cleanNonce) return false;
    const entry = this.nonces.get(cleanNonce);
    if (!entry) return false;
    this.nonces.delete(cleanNonce);
    if (entry.token !== token) return false;
    if (this.nowProvider() > entry.expiresAtMs) return false;
    return true;
  }

  /**
   * Atomically claim and burn a pending token so concurrent or replayed POST requests never double-execute.
   */
  async tryClaimDecision(
    token: string,
    input: {
      action: "approve" | "reject" | "choose";
      optionId?: string;
      decisionText: string;
      note?: string;
    },
  ): Promise<
    | { ok: true; record: ApprovalMagicLinkRecord }
    | {
        ok: false;
        reason: "not_found" | "expired" | "superseded" | "already_decided";
        record?: ApprovalMagicLinkRecord;
      }
  > {
    await this.load();
    const rec = this.links.get(token);
    if (!rec) return { ok: false, reason: "not_found" };
    if (rec.status === "superseded") {
      return { ok: false, reason: "superseded", record: rec };
    }
    if (rec.status !== "pending") {
      return { ok: false, reason: "already_decided", record: rec };
    }
    if (this.isExpired(rec)) {
      return { ok: false, reason: "expired", record: rec };
    }

    // Mutate synchronously BEFORE any await to prevent concurrent race conditions
    const nowIso = new Date(this.nowProvider()).toISOString();
    rec.status =
      input.action === "approve"
        ? "approved"
        : input.action === "reject"
          ? "rejected"
          : "decided";
    rec.decisionText = input.decisionText;
    if (input.note?.trim()) rec.decisionNote = input.note.trim().slice(0, 500);
    rec.decidedAt = nowIso;

    // Also mark any sibling tokens for the same itemId as decided
    for (const other of this.links.values()) {
      if (other.token !== token && other.itemId === rec.itemId && other.status === "pending") {
        other.status = rec.status;
        other.decisionText = rec.decisionText;
        other.decidedAt = nowIso;
      }
    }

    await this.schedulePersist();
    return { ok: true, record: rec };
  }

  async markResolvedByItemId(
    itemId: string,
    status: "approved" | "rejected" | "decided",
    decisionText: string,
    note?: string,
  ): Promise<void> {
    await this.load();
    const nowIso = new Date(this.nowProvider()).toISOString();
    let changed = false;
    for (const rec of this.links.values()) {
      if ((rec.itemId === itemId || rec.approvalId === itemId) && rec.status === "pending") {
        rec.status = status;
        rec.decisionText = decisionText;
        if (note?.trim()) rec.decisionNote = note.trim().slice(0, 500);
        rec.decidedAt = nowIso;
        changed = true;
      }
    }
    if (changed) {
      await this.schedulePersist();
    }
  }

  async regenerateLink(lookup: {
    token?: string;
    shortCode?: string;
  }): Promise<
    | { ok: true; newRecord: ApprovalMagicLinkRecord; oldToken: string }
    | {
        ok: false;
        reason: "not_found" | "already_decided";
        record?: ApprovalMagicLinkRecord;
      }
  > {
    await this.load();
    let target: ApprovalMagicLinkRecord | undefined;
    if (lookup.token) {
      target = this.links.get(lookup.token);
      // Follow superseded chain to the latest token for this item
      let hops = 0;
      while (target?.supersededByToken && hops < 10) {
        const next = this.links.get(target.supersededByToken);
        if (!next) break;
        target = next;
        hops += 1;
      }
    }
    if (!target && lookup.shortCode) {
      const candidates = [...this.links.values()]
        .filter((r) => r.shortCode === lookup.shortCode)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      target = candidates[0];
    }
    if (!target) {
      // Fallback to most recent pending/expired link
      const candidates = [...this.links.values()]
        .filter((r) => r.status === "pending")
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      target = candidates[0];
    }
    if (!target) {
      return { ok: false, reason: "not_found" };
    }
    if (target.status !== "pending") {
      return { ok: false, reason: "already_decided", record: target };
    }

    const nowMs = this.nowProvider();
    const newToken = crypto.randomBytes(32).toString("base64url");
    const newRecord: ApprovalMagicLinkRecord = {
      ...target,
      token: newToken,
      status: "pending",
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.ttlMs).toISOString(),
      supersededByToken: undefined,
    };

    target.status = "superseded";
    target.supersededByToken = newToken;
    this.links.set(newToken, newRecord);
    await this.schedulePersist();
    return { ok: true, newRecord, oldToken: target.token };
  }
}

function escapeHtml(raw: string): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripResidualTitleMarkdown(raw: string): string {
  return String(raw ?? "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/(?<!\w)__([^_\n]+)__(?!\w)/g, "$1")
    .replace(/\*\*/g, "")
    .trim();
}

function extractFileBasename(rawFileUrl: string): string {
  const withoutFragment = rawFileUrl.split(/[?#]/)[0] ?? rawFileUrl;
  const cleaned = withoutFragment.replace(/^file:\/+/i, "").replace(/\/+$/, "");
  const segments = cleaned.split("/").filter(Boolean);
  const last = segments[segments.length - 1] ?? cleaned;
  try {
    return decodeURIComponent(last) || "file";
  } catch {
    return last || "file";
  }
}

function sanitizeSafeHttpUrl(escapedUrl: string): string | null {
  // Reject any HTML-escaped quotes/angle brackets so attribute-breakout attempts are dropped outright.
  if (/&(?:quot|lt|gt|#39);/i.test(escapedUrl)) return null;
  // Unescape `&amp;` back to `&` solely to inspect the real URL, then validate strictly.
  const raw = escapedUrl.replace(/&amp;/g, "&").trim();
  if (!raw) return null;
  // Reject any control characters, whitespace, angle brackets, or quotes.
  if (/[\u0000-\u001f\u007f\s<>"'`]/u.test(raw)) return null;
  if (!/^https?:\/\/[^\s<>"']+$/i.test(raw)) return null;
  return escapeHtml(raw);
}

/**
 * T-060: Zero-dependency, escape-first inline Markdown renderer for H5 approval pages.
 * All input text is HTML-escaped BEFORE any Markdown syntax is converted into tags.
 * Links strictly allow `http://` and `https://` (`target="_blank" rel="noopener noreferrer"`);
 * `file:///` links degrade gracefully to inline filename `<code>` badges;
 * `javascript:`, `data:`, `vbscript:` and unknown schemes are completely neutralized.
 */
export function renderSafeInlineMarkdownHtml(raw: string): string {
  const normalized = String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\u0000/g, "");
  if (!normalized) return "";

  let text = escapeHtml(normalized);
  const tokens: string[] = [];
  const stash = (html: string): string => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000TOK${idx}\u0000`;
  };

  // 1) Inline code spans (protected from any further Markdown parsing)
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${code}</code>`));

  // 2) Markdown images ![alt](url) -> never emit <img> (zero external requests / no onerror vector)
  text = text.replace(
    /!\[([^\]]*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g,
    (_m, alt: string) => stash(alt.trim() ? `[${alt.trim()}]` : "[图片]"),
  );

  // 3) Markdown links [label](url) (supports balanced parentheses inside URLs)
  text = text.replace(
    /\[([^\]\n]+)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g,
    (_m, rawLabel: string, rawUrl: string) => {
      const trimmedUrl = rawUrl.trim();
      if (/^file:\/\//i.test(trimmedUrl)) {
        const display =
          rawLabel.trim() && !/^file:\/\//i.test(rawLabel.trim())
            ? rawLabel.trim()
            : escapeHtml(extractFileBasename(trimmedUrl));
        return stash(`<code class="md-file">${display}</code>`);
      }
      const safeHref = sanitizeSafeHttpUrl(trimmedUrl);
      if (safeHref) {
        return stash(
          `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${rawLabel}</a>`,
        );
      }
      // Blocked scheme (javascript:, data:, vbscript:, etc.) -> render escaped label text only
      return stash(rawLabel);
    },
  );

  // 4) Bare http(s):// auto-links (outside already-stashed code/links)
  text = text.replace(
    /(https?:\/\/[^\s<>"'()[\]{}，。！？、；：）】》]+)/gi,
    (matchedUrl: string) => {
      const safeHref = sanitizeSafeHttpUrl(matchedUrl);
      if (!safeHref) return matchedUrl;
      return stash(
        `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${matchedUrl}</a>`,
      );
    },
  );

  // 5) Bold, italic, strikethrough
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(?<!\w)__([^_\n]+)__(?!\w)/g, "<strong>$1</strong>");
  text = text.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
  text = text.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "<em>$1</em>");

  // 6) Restore stashed code / link tokens and convert remaining newlines to <br>
  text = text.replace(/\u0000TOK(\d+)\u0000/g, (_m, idxStr: string) => tokens[Number(idxStr)] ?? "");
  return text.replace(/\n/g, "<br>");
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function isGfmTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/.test(trimmed);
}

/**
 * T-060: Zero-dependency, escape-first block Markdown renderer for H5 approval details.
 * Supports H1–H4, paragraphs, inline styles, fenced code blocks, ordered/unordered lists,
 * blockquotes, horizontal rules, and horizontally scrollable GFM tables.
 */
export function renderSafeMarkdownHtml(raw: string, depth = 0): string {
  const normalized = String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\u0000/g, "");
  if (!normalized.trim()) return "";

  const lines = normalized.split("\n");
  const blocks: string[] = [];
  let i = 0;

  const isBlockBoundary = (idx: number): boolean => {
    if (idx >= lines.length) return true;
    const l = lines[idx];
    if (!l.trim()) return true;
    if (/^\s*```/.test(l)) return true;
    if (/^\s*(?:[-*_]\s*){3,}$/.test(l)) return true;
    if (/^\s*#{1,4}\s+/.test(l)) return true;
    if (/^\s*>\s?/.test(l)) return true;
    if (/^\s*[-*+•]\s+/.test(l)) return true;
    if (/^\s*\d+[.)]\s+/.test(l)) return true;
    if (l.includes("|") && idx + 1 < lines.length && isGfmTableSeparator(lines[idx + 1])) {
      return true;
    }
    return false;
  };

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1) Fenced code block (``` ... ```)
    if (/^\s*```/.test(line)) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && /^\s*```\s*$/.test(lines[i])) {
        i += 1;
      }
      blocks.push(`<pre class="md-pre"><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // 2) Horizontal rule
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      blocks.push(`<hr class="md-hr">`);
      i += 1;
      continue;
    }

    // 3) Headings H1–H4
    const headingMatch = line.match(/^\s*(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      blocks.push(`<h${level} class="md-h${level}">${renderSafeInlineMarkdownHtml(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // 4) GFM Pipe Table
    if (line.includes("|") && i + 1 < lines.length && isGfmTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers
        .map((h) => `<th>${renderSafeInlineMarkdownHtml(h)}</th>`)
        .join("")}</tr></thead>`;
      const tbody =
        bodyRows.length > 0
          ? `<tbody>${bodyRows
              .map(
                (row) =>
                  `<tr>${headers
                    .map((_h, colIdx) => `<td>${renderSafeInlineMarkdownHtml(row[colIdx] ?? "")}</td>`)
                    .join("")}</tr>`,
              )
              .join("")}</tbody>`
          : "";
      blocks.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // 5) Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const inner =
        depth < 4
          ? renderSafeMarkdownHtml(quoteLines.join("\n"), depth + 1)
          : `<p>${renderSafeInlineMarkdownHtml(quoteLines.join("\n"))}</p>`;
      blocks.push(`<blockquote class="md-quote">${inner}</blockquote>`);
      continue;
    }

    // 6) Unordered list
    if (/^\s*[-*+•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+•]\s+/, ""));
        i += 1;
      }
      blocks.push(
        `<ul class="md-list">${items.map((item) => `<li>${renderSafeInlineMarkdownHtml(item)}</li>`).join("")}</ul>`,
      );
      continue;
    }

    // 7) Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
        i += 1;
      }
      blocks.push(
        `<ol class="md-list">${items.map((item) => `<li>${renderSafeInlineMarkdownHtml(item)}</li>`).join("")}</ol>`,
      );
      continue;
    }

    // 8) Paragraph (merge consecutive plain lines until next block boundary)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockBoundary(i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(`<p>${renderSafeInlineMarkdownHtml(paraLines.join("\n"))}</p>`);
  }

  return blocks.join("");
}

function formatRemainingTtl(expiresAtIso: string, nowMs: number): string {
  const diffMs = Math.max(0, Date.parse(expiresAtIso) - nowMs);
  const totalMin = Math.ceil(diffMs / 60_000);
  if (totalMin < 60) return `剩余约 ${totalMin} 分钟`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `剩余约 ${h} 小时 ${m} 分钟` : `剩余约 ${h} 小时`;
}

const PAGE_STYLE = `
:root{--bg:#f6f7f9;--card:#fff;--text:#18181b;--muted:#636671;--border:#e5e7eb;--primary:#2563eb;--primary-hover:#1d4ed8;--danger:#dc2626;--badge-bg:#eff6ff;--badge-fg:#1d4ed8;--rec-bg:#ecfdf5;--rec-fg:#047857;--code-bg:#f3f4f6;--inline-code-bg:#e5e7eb80;--table-head:#eef1f6;--quote-border:#cbd5e1;}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b22;--text:#f4f4f5;--muted:#9ca3af;--border:#272b36;--primary:#3b82f6;--primary-hover:#2563eb;--danger:#ef4444;--badge-bg:#1e293b;--badge-fg:#93c5fd;--rec-bg:#064e3b;--rec-fg:#6ee7b7;--code-bg:#111318;--inline-code-bg:#272b36;--table-head:#1e222c;--quote-border:#475569;}}
*{box-sizing:border-box}
body{margin:0;padding:16px;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Helvetica Neue",sans-serif;background:var(--bg);color:var(--text);line-height:1.6;-webkit-font-smoothing:antialiased}
.wrap{max-width:640px;margin:0 auto}
.card{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:20px;box-shadow:0 2px 10px rgba(0,0,0,.04)}
.meta{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;font-size:12px}
.badge{padding:3px 9px;border-radius:999px;background:var(--badge-bg);color:var(--badge-fg);font-weight:500}
.badge.high{background:#fef2f2;color:#b91c1c}
.badge.rec{background:var(--rec-bg);color:var(--rec-fg)}
@media (prefers-color-scheme:dark){.badge.high{background:#450a0a;color:#fca5a5}}
h1{margin:0 0 10px;font-size:19px;line-height:1.38}
.summary{font-size:15px;line-height:1.62;margin:0 0 14px;word-break:break-word}
.details{background:var(--code-bg);border:1px solid var(--border);border-radius:12px;padding:14px 16px;font-size:14px;line-height:1.65;word-break:break-word;max-height:480px;overflow:auto;margin:0 0 16px;color:var(--text)}
.md-body>*:first-child{margin-top:0}
.md-body>*:last-child{margin-bottom:0}
.md-body p{margin:0 0 10px}
.md-body .md-h1{font-size:17px;line-height:1.4;margin:14px 0 8px;font-weight:700}
.md-body .md-h2{font-size:16px;line-height:1.4;margin:13px 0 7px;font-weight:700}
.md-body .md-h3{font-size:15px;line-height:1.4;margin:12px 0 6px;font-weight:600}
.md-body .md-h4{font-size:14px;line-height:1.4;margin:10px 0 5px;font-weight:600;color:var(--muted)}
.md-body .md-list{margin:6px 0 10px;padding-left:20px}
.md-body .md-list li{margin:4px 0}
.md-body .md-quote{margin:8px 0 10px;padding:6px 12px;border-left:3px solid var(--quote-border);color:var(--muted);background:rgba(127,127,127,.05);border-radius:0 8px 8px 0}
.md-body .md-hr{border:0;border-top:1px solid var(--border);margin:12px 0}
.md-body .md-pre{margin:8px 0 10px;padding:10px 12px;border-radius:8px;background:var(--card);border:1px solid var(--border);overflow-x:auto;-webkit-overflow-scrolling:touch;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12.5px;line-height:1.5}
.md-body .md-pre code{background:transparent;padding:0;border-radius:0;font-size:inherit}
.md-inline code,.md-body code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:.9em;background:var(--inline-code-bg);padding:1px 5px;border-radius:5px;word-break:break-word}
.md-inline code.md-file,.md-body code.md-file{color:var(--badge-fg);background:var(--badge-bg)}
.md-inline a,.md-body a{color:var(--primary);text-decoration:underline;text-underline-offset:2px;overflow-wrap:anywhere}
.md-table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;margin:10px 0;border:1px solid var(--border);border-radius:8px;background:var(--card)}
.md-table{border-collapse:collapse;width:100%;font-size:13px;line-height:1.5}
.md-table th,.md-table td{padding:7px 10px;border-bottom:1px solid var(--border);border-right:1px solid var(--border);text-align:left;vertical-align:top}
.md-table th:last-child,.md-table td:last-child{border-right:0}
.md-table tr:last-child td{border-bottom:0}
.md-table th{background:var(--table-head);font-weight:600;white-space:nowrap}
.opt-list{display:flex;flex-direction:column;gap:10px;margin:14px 0}
.opt-card{border:1px solid var(--border);border-radius:12px;padding:12px 14px}
.opt-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;font-weight:600;font-size:15px}
.opt-desc{font-size:14px;color:var(--muted);margin:0 0 10px;line-height:1.58;word-break:break-word}
textarea{width:100%;min-height:64px;border:1px solid var(--border);border-radius:10px;padding:10px 12px;font-size:14px;background:var(--bg);color:var(--text);resize:vertical;margin:10px 0 14px}
.actions{display:flex;flex-direction:column;gap:10px}
button{width:100%;padding:12px 16px;border-radius:11px;border:0;font-size:15px;font-weight:600;cursor:pointer;transition:opacity .15s}
button.primary{background:var(--primary);color:#fff}
button.primary:hover{background:var(--primary-hover)}
button.secondary{background:transparent;border:1px solid var(--border);color:var(--text)}
button.danger{background:transparent;border:1px solid var(--danger);color:var(--danger)}
button:disabled{opacity:.5;cursor:not-allowed}
.status-box{padding:14px;border-radius:12px;background:var(--code-bg);border:1px solid var(--border);font-size:14px;margin-top:12px}
.muted{color:var(--muted);font-size:13px}
`;

export function renderApprovalNotFoundHtml(): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>链接无效</title><style>${PAGE_STYLE}</style></head><body><div class="wrap"><div class="card"><h1>链接无效或不存在</h1><p class="muted">请确认链接是否完整，或在你的外部聊天通道或 Paseo Bot 对话流中向管家查询当前待办。</p></div></div></body></html>`;
}

export function renderApprovalExpiredHtml(record: ApprovalMagicLinkRecord): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>审批链接已过期</title><style>${PAGE_STYLE}</style></head><body><div class="wrap"><div class="card"><div class="meta"><span class="badge">${escapeHtml(record.sourceGroup)}</span><span class="badge">已过期</span></div><h1>该审批链接已过期</h1><p class="summary">此链接已超过 24 小时有效期或已被新链接替换，无法继续提交。</p><div class="status-box">请在你的外部聊天通道或 Paseo Bot 对话流中<strong>引用原审批消息</strong>并回复「<strong>重新生成链接</strong>」，即可立即获取新的 24 小时审批链接。</div></div></div></body></html>`;
}

export function renderApprovalAlreadyDecidedHtml(record: ApprovalMagicLinkRecord): string {
  const decidedTime = record.decidedAt
    ? new Date(record.decidedAt).toLocaleString("zh-CN", { hour12: false })
    : "此前";
  const resultLabel = record.decisionText || (record.status === "approved" ? "已批准" : record.status === "rejected" ? "已拒绝" : "已处理");
  const cleanTitle = stripResidualTitleMarkdown(record.title);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>审批已完成</title><style>${PAGE_STYLE}</style></head><body><div class="wrap"><div class="card"><div class="meta"><span class="badge">${escapeHtml(record.sourceGroup)}</span><span class="badge rec">已完成</span></div><h1>${escapeHtml(cleanTitle)}</h1><div class="status-box">该审批已于 <strong>${escapeHtml(decidedTime)}</strong> 完成处理（结果：<strong>${escapeHtml(resultLabel)}</strong>），无需重复操作。</div>${record.decisionNote ? `<p class="muted" style="margin-top:10px">补充批示：${escapeHtml(record.decisionNote)}</p>` : ""}</div></div></body></html>`;
}

export function renderApprovalPendingHtml(
  record: ApprovalMagicLinkRecord,
  nonce: string,
  nowMs = Date.now(),
): string {
  const riskLabel =
    record.riskLevel === "high" ? "高风险" : record.riskLevel === "medium" ? "中风险" : "常规";
  const ttlLabel = formatRemainingTtl(record.expiresAt, nowMs);
  const isMulti = record.options.length >= 2;
  const showDetails = Boolean(record.details && record.details.trim() && record.details.trim() !== record.summary.trim());
  const cleanTitle = stripResidualTitleMarkdown(record.title);

  const optionsHtml = isMulti
    ? `<div class="opt-list">${record.options
        .map(
          (opt) => `<div class="opt-card"><div class="opt-head"><span>${escapeHtml(stripResidualTitleMarkdown(opt.label))}</span>${opt.recommended ? `<span class="badge rec">推荐</span>` : ""}</div><p class="opt-desc md-inline">${renderSafeInlineMarkdownHtml(opt.description)}</p><button type="button" class="${opt.recommended ? "primary" : "secondary"}" data-action="choose" data-option-id="${escapeHtml(opt.id)}" data-label="${escapeHtml(stripResidualTitleMarkdown(opt.label))}">选择 ${escapeHtml(stripResidualTitleMarkdown(opt.label))}</button></div>`,
        )
        .join("")}</div>`
    : "";

  const singleActionsHtml = !isMulti
    ? `<div class="actions"><button type="button" class="primary" data-action="approve">批准执行</button><button type="button" class="danger" data-action="reject">拒绝 / 取消</button></div>`
    : `<div class="actions"><button type="button" class="danger" data-action="reject">驳回 / 取消</button></div>`;

  const clientScript = `
<script>
(function(){
  var token = ${JSON.stringify(record.token)};
  var nonce = ${JSON.stringify(nonce)};
  var submitted = false;
  var buttons = Array.prototype.slice.call(document.querySelectorAll('button[data-action]'));
  var noteEl = document.getElementById('decision-note');
  var feedbackEl = document.getElementById('feedback');
  function setLocked(locked){
    buttons.forEach(function(b){ b.disabled = locked; });
    if (noteEl) noteEl.disabled = locked;
  }
  buttons.forEach(function(btn){
    btn.addEventListener('click', function(){
      if (submitted) return;
      submitted = true;
      setLocked(true);
      feedbackEl.style.display = 'block';
      feedbackEl.textContent = '正在提交决策，请稍候…';
      var payload = {
        nonce: nonce,
        action: btn.getAttribute('data-action'),
        optionId: btn.getAttribute('data-option-id') || undefined,
        note: noteEl ? noteEl.value.trim() : ''
      };
      fetch('/a/' + encodeURIComponent(token) + '/decide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function(r){ return r.json().then(function(j){ return { status: r.status, body: j }; }); })
        .then(function(res){
          if (res.body && res.body.ok) {
            feedbackEl.textContent = '✅ ' + (res.body.message || '决策已提交，下游已恢复执行。');
          } else {
            feedbackEl.textContent = '⚠️ ' + ((res.body && res.body.error) || '提交失败，请刷新页面查看状态。');
          }
        })
        .catch(function(){
          feedbackEl.textContent = '⚠️ 网络异常，请稍后刷新页面确认是否已提交。';
        });
    });
  });
})();
</script>`;

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(cleanTitle)}</title><style>${PAGE_STYLE}</style></head><body><div class="wrap"><div class="card"><div class="meta"><span class="badge">${escapeHtml(record.sourceGroup)}</span><span class="badge ${record.riskLevel === "high" ? "high" : ""}">${riskLabel}</span><span class="badge">${escapeHtml(ttlLabel)}</span></div><h1>${escapeHtml(cleanTitle)}</h1><div class="summary md-inline">${renderSafeInlineMarkdownHtml(record.summary)}</div>${showDetails ? `<div class="details md-body">${renderSafeMarkdownHtml(record.details!)}</div>` : ""}${optionsHtml}<label class="muted" for="decision-note">补充批示（可选）</label><textarea id="decision-note" placeholder="可附一句补充说明，例如：按推荐先灰度 24 小时"></textarea>${singleActionsHtml}<div id="feedback" class="status-box" style="display:none"></div></div></div>${clientScript}</body></html>`;
}
