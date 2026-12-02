import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { tokenizeBilingual } from "./memory-graph.ts";

/**
 * Resolve a filesystem path to its canonical on-disk casing and symlink target
 * (e.g. unifying `/workspace/DemoGateway` and `/workspace/demogateway` on case-insensitive APFS/NTFS).
 * Falls back cleanly to `path.resolve` if the path does not exist on disk.
 */
export async function canonicalizePath(rawPath: string): Promise<string> {
  return canonicalizePathSync(rawPath);
}

export function canonicalizePathSync(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  try {
    return typeof fsSync.realpathSync.native === "function"
      ? fsSync.realpathSync.native(resolved)
      : fsSync.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Match a project/company keyword against a lowercased query:
 * - Pure ASCII identifiers use Latin word boundaries (`(?<![a-z0-9])...(?![a-z0-9])`),
 *   which naturally matches CJK-embedded tokens without spaces (e.g. `一下acme可能`)
 *   while preventing false substring hits inside longer Latin words.
 * - Non-ASCII / mixed terms use standard substring matching.
 */
function matchesQueryTerm(queryLower: string, termLower: string): boolean {
  if (!termLower) return false;
  if (/^[a-z0-9][a-z0-9._-]*$/i.test(termLower)) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(termLower)}(?![a-z0-9])`, "i");
    return re.test(queryLower);
  }
  return queryLower.includes(termLower);
}

export const AGENT_CARD_HIGH_CONFIDENCE = 0.72;
export const AGENT_CARD_MIN_MARGIN = 0.18;
export const AGENT_CARD_LOW_CONFIDENCE = 0.42;
export const AGENT_CARD_L1_CONFIDENCE_THRESHOLD = 0.8;

export const AgentCardSchema = z.object({
  version: z.number().int().positive().default(1),
  company: z.string().min(1),
  summary: z.string().default(""),
  tags: z.array(z.string()).default([]),
  utterances: z.array(z.string()).default([]),
  negativeTags: z.array(z.string()).default([]),
  updatedAt: z.string().optional(),
});
export type AgentCard = z.output<typeof AgentCardSchema>;

export interface LoadedAgentCard {
  cwd: string;
  cardPath: string;
  mtimeMs: number;
  card: AgentCard;
}

export interface AgentCardScoreCandidate {
  cwd: string;
  company: string;
  card: AgentCard;
  score: number;
  tagScore: number;
  utteranceScore: number;
  memoryGraphScore: number;
  negativePenalty: number;
  matchedTags: string[];
  negativeHits: string[];
}

export type Stage1RoutingAction = "route_direct" | "gray_zone" | "fallback_general";

export interface AgentCardStage1Result {
  action: Stage1RoutingAction;
  top1?: AgentCardScoreCandidate;
  top2?: AgentCardScoreCandidate;
  margin: number;
  candidates: AgentCardScoreCandidate[];
  latencyMs: number;
}

export interface AgentCardGrayZoneDecision {
  decision: "route" | "general";
  targetCwd?: string;
  confidence: number;
  reason: string;
}

export interface AgentCardRoutingResult {
  decision: "route" | "general";
  targetCwd?: string;
  company?: string;
  stage: "L0" | "L1";
  confidence: number;
  margin: number;
  reason: string;
  candidates: AgentCardScoreCandidate[];
}

interface CachedCardEntry {
  mtimeMs: number;
  loaded: LoadedAgentCard | null;
}

/**
 * Dynamic `.company/agent-card.json` discovery registry with file-mtime hot caching.
 * Zero hardcoded private companies; gracefully skips workspaces without agent cards.
 */
export class AgentCardRegistry {
  private readonly cache = new Map<string, CachedCardEntry>();

  private async loadCardForNormalizedCwd(normCwd: string): Promise<LoadedAgentCard | null> {
    const cardPath = path.join(normCwd, ".company", "agent-card.json");
    let statMtimeMs: number;
    try {
      const stat = await fs.stat(cardPath);
      if (!stat.isFile()) {
        this.cache.delete(normCwd);
        return null;
      }
      statMtimeMs = stat.mtimeMs;
    } catch {
      this.cache.delete(normCwd);
      return null;
    }

    const cached = this.cache.get(normCwd);
    if (cached && cached.mtimeMs === statMtimeMs) {
      return cached.loaded;
    }

    try {
      const rawText = await fs.readFile(cardPath, "utf8");
      const parsedJson = JSON.parse(rawText) as unknown;
      const parsedCard = AgentCardSchema.safeParse(parsedJson);
      if (!parsedCard.success) {
        this.cache.set(normCwd, { mtimeMs: statMtimeMs, loaded: null });
        return null;
      }
      const loaded: LoadedAgentCard = {
        cwd: normCwd,
        cardPath,
        mtimeMs: statMtimeMs,
        card: parsedCard.data,
      };
      this.cache.set(normCwd, { mtimeMs: statMtimeMs, loaded });
      return loaded;
    } catch {
      this.cache.set(normCwd, { mtimeMs: statMtimeMs, loaded: null });
      return null;
    }
  }

  /**
   * T-058: Look up a single workspace's `.company/agent-card.json` using the shared
   * mtime hot cache without evicting other cached workspaces.
   * T-069: Canonicalizes on-disk path casing/symlinks so macOS/Windows case variants
   * resolve to the same physical workspace.
   */
  async getCard(workspaceCwd: string): Promise<LoadedAgentCard | null> {
    const clean = (workspaceCwd ?? "").trim();
    if (!clean) return null;
    const canonical = await canonicalizePath(clean);
    return this.loadCardForNormalizedCwd(canonical);
  }

  async discover(workspaceCwds: readonly string[]): Promise<LoadedAgentCard[]> {
    const normalizedSet = new Set<string>();
    for (const rawCwd of workspaceCwds) {
      const clean = (rawCwd ?? "").trim();
      if (!clean) continue;
      normalizedSet.add(await canonicalizePath(clean));
    }

    // Evict stale workspaces no longer in the known list
    for (const key of this.cache.keys()) {
      if (!normalizedSet.has(key)) {
        this.cache.delete(key);
      }
    }

    const loadedList: LoadedAgentCard[] = [];
    for (const normCwd of normalizedSet) {
      const loaded = await this.loadCardForNormalizedCwd(normCwd);
      if (loaded) loadedList.push(loaded);
    }

    return loadedList;
  }

  clear(): void {
    this.cache.clear();
  }
}

const GENERIC_TAG_STOPWORDS = new Set([
  "项目",
  "任务",
  "系统",
  "工具",
  "助手",
  "服务",
  "问题",
  "代码",
  "管理",
  "分析",
  "规划",
  "优化",
  "查询",
  "project",
  "task",
  "system",
  "tool",
  "service",
  "helper",
]);

function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(1, val));
}

function isDistinctiveTag(tag: string): boolean {
  const clean = tag.trim().toLowerCase();
  if (!clean || GENERIC_TAG_STOPWORDS.has(clean)) return false;
  return clean.length >= 3 || /[a-z0-9]/i.test(clean);
}

/**
 * Stage 1 · L0 millisecond-level multi-signal confidence scorer (0 tokens).
 * Signals:
 *   - tags exact/substring matching (distinguishing domain-specific tags vs generic words)
 *   - utterances + summary bilingual bigram BM25 similarity
 *   - M9 memory-graph 1-hop projectKey / entity hits
 *   - negativeTags hard disambiguation penalty
 */
export function scoreAgentCards(input: {
  query: string;
  cards: readonly LoadedAgentCard[];
  memoryGraphProjectKeys?: readonly string[];
  memoryGraphEntities?: readonly string[];
}): AgentCardStage1Result {
  const startNs =
    typeof process !== "undefined" && process.hrtime?.bigint ? process.hrtime.bigint() : null;
  const startMs = Date.now();
  const cleanQuery = (input.query ?? "").trim();
  const queryLower = cleanQuery.toLowerCase();
  const queryTokens = tokenizeBilingual(cleanQuery);
  const queryTokenSet = new Set(queryTokens);

  if (!cleanQuery || input.cards.length === 0) {
    return {
      action: "fallback_general",
      margin: 0,
      candidates: [],
      latencyMs: 0,
    };
  }

  // Build BM25 corpus across cards (utterances + summary + company + tags)
  const docTokens: string[][] = [];
  const docTermFreqs: Map<string, number>[] = [];
  const df = new Map<string, number>();
  let totalDocLen = 0;

  for (const loaded of input.cards) {
    const docText = [
      loaded.card.company,
      loaded.card.summary,
      ...loaded.card.utterances,
      ...loaded.card.tags,
    ].join(" ");
    const toks = tokenizeBilingual(docText);
    docTokens.push(toks);
    totalDocLen += toks.length;
    const tf = new Map<string, number>();
    for (const t of toks) {
      tf.set(t, (tf.get(t) ?? 0) + 1);
    }
    docTermFreqs.push(tf);
    for (const t of tf.keys()) {
      df.set(t, (df.get(t) ?? 0) + 1);
    }
  }

  const N = Math.max(1, input.cards.length);
  const avgDocLen = totalDocLen / N || 1;
  const k1 = 1.5;
  const b = 0.75;

  const projectKeysLower = (input.memoryGraphProjectKeys ?? [])
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const entitiesLower = (input.memoryGraphEntities ?? [])
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length >= 2);

  const candidates: AgentCardScoreCandidate[] = [];

  for (let i = 0; i < input.cards.length; i += 1) {
    const loaded = input.cards[i];
    const { card } = loaded;
    const tf = docTermFreqs[i];
    const docLen = docTokens[i].length || 1;

    // 1. Tags matching
    let rawTagScore = 0;
    const matchedTags: string[] = [];
    for (const rawTag of card.tags) {
      const tag = rawTag.trim();
      const tagLower = tag.toLowerCase();
      if (tagLower.length < 2) continue;
      if (queryLower.includes(tagLower)) {
        matchedTags.push(tag);
        if (GENERIC_TAG_STOPWORDS.has(tagLower)) {
          rawTagScore += 0.12;
        } else if (isDistinctiveTag(tag)) {
          rawTagScore += 0.48;
        } else {
          rawTagScore += 0.34;
        }
      }
    }
    // Company name explicit mention boosts tagScore strongly
    const companyParts = card.company
      .split(/[·•\-—/()（）\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 3);
    let explicitProjectBoostApplied = false;
    for (const part of companyParts) {
      if (matchesQueryTerm(queryLower, part.toLowerCase())) {
        matchedTags.push(part);
        rawTagScore += 0.52;
        explicitProjectBoostApplied = true;
        break;
      }
    }
    // T-069: Explicit directory basename mention (e.g. CJK-embedded Latin project name like
    // "研究一下mytool可能...") boosts tagScore even if the card's company title is Chinese-only.
    const baseNameRaw = path.basename(loaded.cwd).trim();
    const baseNameLower = baseNameRaw.toLowerCase();
    if (
      !explicitProjectBoostApplied &&
      baseNameLower.length >= 4 &&
      !GENERIC_TAG_STOPWORDS.has(baseNameLower) &&
      matchesQueryTerm(queryLower, baseNameLower)
    ) {
      matchedTags.push(baseNameRaw);
      rawTagScore += 0.52;
    }
    const tagScore = Math.min(0.64, rawTagScore);

    // 2. Utterances & summary bilingual bigram BM25 + best utterance overlap
    let rawBm25 = 0;
    for (const qt of queryTokenSet) {
      const freq = tf.get(qt) ?? 0;
      if (freq === 0) continue;
      const docFreq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const num = freq * (k1 + 1);
      const denom = freq + k1 * (1 - b + (b * docLen) / avgDocLen);
      rawBm25 += idf * (num / denom);
    }
    const bm25Norm = rawBm25 > 0 ? rawBm25 / (rawBm25 + 2.2) : 0;

    let bestUtteranceOverlap = 0;
    for (const utt of card.utterances) {
      const uttToks = new Set(tokenizeBilingual(utt));
      if (uttToks.size === 0 || queryTokenSet.size === 0) continue;
      let shared = 0;
      for (const qt of queryTokenSet) {
        if (uttToks.has(qt)) shared += 1;
      }
      const overlap = shared / Math.min(uttToks.size, queryTokenSet.size);
      if (overlap > bestUtteranceOverlap) bestUtteranceOverlap = overlap;
    }
    const utteranceScore = Math.min(0.36, bm25Norm * 0.22 + bestUtteranceOverlap * 0.24);

    // 3. M9 memory-graph 1-hop project/entity boost
    let memoryGraphScore = 0;
    const companyLower = card.company.toLowerCase();
    const hitsProject = projectKeysLower.some(
      (pk) =>
        pk === baseNameLower ||
        companyLower.includes(pk) ||
        pk.includes(baseNameLower),
    );
    if (hitsProject) {
      memoryGraphScore = 0.28;
    } else if (entitiesLower.length > 0) {
      const cardTagsLower = card.tags.map((t) => t.trim().toLowerCase());
      const entityHitsTag = entitiesLower.some((ent) =>
        cardTagsLower.some((t) => t.length >= 2 && (ent.includes(t) || t.includes(ent))),
      );
      if (entityHitsTag) {
        memoryGraphScore = 0.16;
      }
    }

    // 4. Negative tags disambiguation penalty
    const negativeHits: string[] = [];
    for (const rawNeg of card.negativeTags) {
      const neg = rawNeg.trim();
      const negLower = neg.toLowerCase();
      if (negLower.length >= 2 && queryLower.includes(negLower)) {
        negativeHits.push(neg);
      }
    }
    const negativePenalty = negativeHits.length > 0 ? Math.min(0.85, negativeHits.length * 0.6) : 0;

    const score = clamp01(tagScore + utteranceScore + memoryGraphScore - negativePenalty);

    candidates.push({
      cwd: loaded.cwd,
      company: card.company,
      card,
      score: Number(score.toFixed(4)),
      tagScore: Number(tagScore.toFixed(4)),
      utteranceScore: Number(utteranceScore.toFixed(4)),
      memoryGraphScore: Number(memoryGraphScore.toFixed(4)),
      negativePenalty: Number(negativePenalty.toFixed(4)),
      matchedTags: [...new Set(matchedTags)],
      negativeHits,
    });
  }

  candidates.sort((a, b) => b.score - a.score);

  const top1 = candidates[0];
  const top2 = candidates[1];
  const margin = Number(((top1?.score ?? 0) - (top2?.score ?? 0)).toFixed(4));

  let action: Stage1RoutingAction = "fallback_general";
  if (top1) {
    if (
      top1.score >= AGENT_CARD_HIGH_CONFIDENCE &&
      margin >= AGENT_CARD_MIN_MARGIN &&
      top1.negativeHits.length === 0
    ) {
      action = "route_direct";
    } else if (top1.score >= AGENT_CARD_LOW_CONFIDENCE) {
      action = "gray_zone";
    } else {
      action = "fallback_general";
    }
  }

  const elapsedMs = startNs
    ? Number(process.hrtime.bigint() - startNs) / 1e6
    : Date.now() - startMs;

  return {
    action,
    top1,
    top2,
    margin,
    candidates,
    latencyMs: Number(elapsedMs.toFixed(3)),
  };
}

/**
 * Build a minimal Stage 2 prompt passing ONLY Top-3 candidate cards to L1
 * for conservative gray-zone disambiguation.
 */
export function buildAgentCardGrayZonePrompt(
  query: string,
  candidates: readonly AgentCardScoreCandidate[],
): string {
  const top3 = candidates.slice(0, 3).map((c) => ({
    targetCwd: c.cwd,
    company: c.company,
    summary: c.card.summary,
    tags: c.card.tags.slice(0, 12),
    negativeTags: c.card.negativeTags.slice(0, 8),
    l0Score: c.score,
  }));

  return [
    "# Conservative Agent Card Gray-Zone Router (Stage 2)",
    "你是严谨的保守路由裁决器。核心铁律：**宁缺毋滥，拿不准时绝不硬分，一律输出 decision=\"general\" 回退通用 Agent**。",
    "- 仅当用户请求**非常明确**属于某个候选公司的核心职责且无任何歧义（confidence >= 0.80）时，才输出 `decision: \"route\"` 与对应的 `targetCwd`。",
    "- 闲聊、通用常识问答、跨领域模糊问题、或多家候选都沾边拿不准时，一律输出 `decision: \"general\"`。",
    "",
    `[用户请求（已结合上下文重写）]\n${query.slice(0, 600)}`,
    "",
    `[Top-${top3.length} 候选公司名片]\n${JSON.stringify(top3, null, 2)}`,
    "",
    "仅输出严格 JSON 对象，不要输出任何额外说明：",
    '{"decision":"route"|"general","targetCwd":"仅 decision=route 时填写候选中的 targetCwd","confidence":0.0,"reason":"简短理由"}',
  ].join("\n");
}

/**
 * Parse Stage 2 L1 gray-zone decision defensively and enforce the conservative >= 0.80 bar.
 */
export function parseAgentCardGrayZoneDecision(
  rawOutput: string,
  candidates: readonly AgentCardScoreCandidate[],
): AgentCardGrayZoneDecision {
  const raw = (rawOutput ?? "").trim();
  if (!raw) {
    return { decision: "general", confidence: 0, reason: "empty_l1_response" };
  }

  const jsonCandidates: string[] = [];
  for (const m of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]?.trim()) jsonCandidates.push(m[1].trim());
  }
  jsonCandidates.push(raw);
  const firstObj = raw.indexOf("{");
  const lastObj = raw.lastIndexOf("}");
  if (firstObj !== -1 && lastObj > firstObj) {
    jsonCandidates.push(raw.slice(firstObj, lastObj + 1));
  }

  let parsed: Record<string, unknown> | null = null;
  for (const candidate of jsonCandidates) {
    try {
      const obj = JSON.parse(candidate) as unknown;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
        break;
      }
    } catch {
      // Try next
    }
  }

  if (!parsed) {
    return { decision: "general", confidence: 0, reason: "unparseable_l1_response" };
  }

  const decision = String(parsed.decision ?? "general").trim().toLowerCase();
  const confidence =
    typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
      ? clamp01(parsed.confidence)
      : 0;
  const reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 120) : "";

  if (decision !== "route" || confidence < AGENT_CARD_L1_CONFIDENCE_THRESHOLD) {
    return {
      decision: "general",
      confidence,
      reason: reason || "below_conservative_threshold",
    };
  }

  const targetCwd = typeof parsed.targetCwd === "string" ? parsed.targetCwd.trim() : "";
  const allowedTop3 = candidates.slice(0, 3);
  const matched = allowedTop3.find(
    (c) =>
      c.cwd === targetCwd ||
      path.resolve(c.cwd) === (targetCwd ? path.resolve(targetCwd) : "") ||
      c.company.toLowerCase() === targetCwd.toLowerCase(),
  );

  if (!matched) {
    return {
      decision: "general",
      confidence: 0,
      reason: "target_not_in_top3",
    };
  }

  return {
    decision: "route",
    targetCwd: matched.cwd,
    confidence,
    reason: reason || "l1_high_confidence_route",
  };
}

/**
 * Full conservative two-stage probabilistic router:
 * Stage 1 (L0 0-Token) -> high confidence routes directly; low confidence falls back to general;
 * gray zone -> Stage 2 (L1 Top-3 conservative judge, requires route && confidence >= 0.80).
 */
export async function resolveAgentCardRouting(input: {
  query: string;
  cards: readonly LoadedAgentCard[];
  memoryGraphProjectKeys?: readonly string[];
  memoryGraphEntities?: readonly string[];
  grayZoneJudge?: (prompt: string) => Promise<string>;
}): Promise<AgentCardRoutingResult> {
  const stage1 = scoreAgentCards({
    query: input.query,
    cards: input.cards,
    memoryGraphProjectKeys: input.memoryGraphProjectKeys,
    memoryGraphEntities: input.memoryGraphEntities,
  });

  if (stage1.action === "route_direct" && stage1.top1) {
    return {
      decision: "route",
      targetCwd: stage1.top1.cwd,
      company: stage1.top1.company,
      stage: "L0",
      confidence: stage1.top1.score,
      margin: stage1.margin,
      reason: "l0_high_confidence",
      candidates: stage1.candidates,
    };
  }

  if (stage1.action === "fallback_general" || !stage1.top1) {
    return {
      decision: "general",
      stage: "L0",
      confidence: stage1.top1?.score ?? 0,
      margin: stage1.margin,
      reason: "l0_low_confidence_fallback",
      candidates: stage1.candidates,
    };
  }

  // Gray zone (0.42 <= top1 < 0.72 or margin < 0.18) -> Stage 2 conservative L1 judge
  if (!input.grayZoneJudge) {
    return {
      decision: "general",
      stage: "L0",
      confidence: stage1.top1.score,
      margin: stage1.margin,
      reason: "gray_zone_no_judge_fallback",
      candidates: stage1.candidates,
    };
  }

  const prompt = buildAgentCardGrayZonePrompt(input.query, stage1.candidates);
  let rawJudge = "";
  try {
    rawJudge = await input.grayZoneJudge(prompt);
  } catch {
    return {
      decision: "general",
      stage: "L1",
      confidence: 0,
      margin: stage1.margin,
      reason: "l1_judge_error_fallback",
      candidates: stage1.candidates,
    };
  }

  const judged = parseAgentCardGrayZoneDecision(rawJudge, stage1.candidates);
  if (judged.decision === "route" && judged.targetCwd) {
    const matched = stage1.candidates.find((c) => c.cwd === judged.targetCwd);
    return {
      decision: "route",
      targetCwd: judged.targetCwd,
      company: matched?.company,
      stage: "L1",
      confidence: judged.confidence,
      margin: stage1.margin,
      reason: judged.reason,
      candidates: stage1.candidates,
    };
  }

  return {
    decision: "general",
    stage: "L1",
    confidence: judged.confidence,
    margin: stage1.margin,
    reason: judged.reason,
    candidates: stage1.candidates,
  };
}

/**
 * T-051: Guardrail against L1 `escalate_task` guessing a wrong company workspace `cwd`
 * after L0 conservative routing already returned `fallback_general`.
 * Rejects L1-guessed company workspaces when the user did not explicitly mention the project
 * AND the target company's `.company/agent-card.json` either hits `negativeTags` or scores
 * below `AGENT_CARD_LOW_CONFIDENCE`.
 */
export function shouldAcceptL1SuggestedCwd(input: {
  suggestedCwd: string;
  userQuery: string;
  cards: readonly LoadedAgentCard[];
}): {
  accepted: boolean;
  reason: string;
  score?: number;
  negativeHits?: string[];
} {
  const cleanSuggested = (input.suggestedCwd ?? "").trim();
  const cleanQuery = (input.userQuery ?? "").trim();
  if (!cleanSuggested || !cleanQuery) {
    return { accepted: true, reason: "missing_input" };
  }

  const normSuggested = canonicalizePathSync(cleanSuggested);
  const queryLower = cleanQuery.toLowerCase();
  const baseLower = path.basename(normSuggested).toLowerCase();

  // If the user explicitly mentioned the path or directory basename, honor it.
  if (
    queryLower.includes(normSuggested.toLowerCase()) ||
    (baseLower.length >= 3 && matchesQueryTerm(queryLower, baseLower))
  ) {
    return { accepted: true, reason: "explicit_user_mention" };
  }

  const targetCard = input.cards.find((c) => canonicalizePathSync(c.cwd) === normSuggested);
  if (!targetCard) {
    return { accepted: true, reason: "no_agent_card" };
  }

  // Also honor explicit company name mention
  const companyParts = targetCard.card.company
    .split(/[·•\-—/()（）\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 3);
  if (companyParts.some((part) => queryLower.includes(part.toLowerCase()))) {
    return { accepted: true, reason: "explicit_company_mention" };
  }

  const stage1 = scoreAgentCards({
    query: cleanQuery,
    cards: input.cards,
  });
  const targetCand = stage1.candidates.find((c) => canonicalizePathSync(c.cwd) === normSuggested);
  if (!targetCand) {
    return { accepted: false, reason: "missing_card_candidate" };
  }

  if (targetCand.negativeHits.length > 0) {
    return {
      accepted: false,
      reason: "negative_tag_hit",
      score: targetCand.score,
      negativeHits: targetCand.negativeHits,
    };
  }

  if (targetCand.score < AGENT_CARD_LOW_CONFIDENCE) {
    return {
      accepted: false,
      reason: "below_card_low_confidence",
      score: targetCand.score,
      negativeHits: targetCand.negativeHits,
    };
  }

  return {
    accepted: true,
    reason: "card_evidence_ok",
    score: targetCand.score,
    negativeHits: targetCand.negativeHits,
  };
}
