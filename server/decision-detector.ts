import path from "node:path";

export interface ExternalApprovalCommand {
  action: "approve" | "reject";
  code?: string;
}

export interface ExternalDecisionReply {
  action: "approve" | "reject" | "choose";
  code?: string;
  choiceText?: string;
}

/**
 * Strict Sentinel approval command parser for external channels.
 * Ambiguous replies like "好" / "嗯" / "行" / "ok" / bare "确认" NEVER match.
 */
export function parseExternalApprovalCommand(text: string): ExternalApprovalCommand | null {
  const clean = (text ?? "").trim();
  if (!clean) return null;

  const approveMatch = /^(?:确认|同意|批准|放行|approve)\s+(\d{4})$/i.exec(clean);
  if (approveMatch) {
    return { action: "approve", code: approveMatch[1] };
  }

  const rejectMatch = /^(?:取消|拒绝|不同意|不批准|reject|cancel)(?:\s+(\d{4}))?$/i.exec(clean);
  if (rejectMatch) {
    return { action: "reject", ...(rejectMatch[1] ? { code: rejectMatch[1] } : {}) };
  }

  return null;
}

/**
 * Parse external or chat decision reply for delegated task callbacks:
 * - "确认 4821" / "approve 4821" -> approve (required for approval/permission)
 * - "取消" / "拒绝 4821" -> reject
 * - "选A" / "方案B" / "4821 选A" / "按方案1来" -> choose (allowed ONLY for kind="decision", NEVER for approval/permission)
 * Vague replies ("好"/"嗯"/"行"/"ok") ALWAYS return null.
 */
export function parseExternalDecisionReply(text: string): ExternalDecisionReply | null {
  const approval = parseExternalApprovalCommand(text);
  if (approval) return approval;

  const clean = (text ?? "").trim();
  if (!clean) return null;

  // Optional leading OR trailing 4-digit code + choice expression, e.g. "4821 选A", "选A 3255", "选方案B 1574", "按方案1"
  const choiceMatch =
    /^(?:(\d{4})\s+)?(?:(?:选|选择|用|按|走|采用|拍板)\s*(?:方案\s*)?([A-Za-z1-9]|第[一二三四])(?:方案)?|方案\s*([A-Za-z1-9])(?:\s*(?:吧|来|可以|行|走起))?)(?:\s+(\d{4}))?$/iu.exec(
      clean,
    );
  if (choiceMatch) {
    if (choiceMatch[1] && choiceMatch[4]) return null;
    const code = choiceMatch[1] || choiceMatch[4];
    return {
      action: "choose",
      ...(code ? { code } : {}),
      choiceText: clean,
    };
  }

  return null;
}

const EXPLICIT_SHORT_DECISION_DIRECTIVE_RE =
  /^(?:确认(?:执行|继续|推进|按此执行|方案)?|同意(?:执行|继续|推进|按此执行)?|批准(?:执行)?|按推荐(?:方案)?(?:来|走|执行|吧)?|就?按推荐|用推荐(?:方案)?|选推荐(?:方案)?|就这么办|照这个办|可以执行)$/u;

/**
 * T-064: Strict whitelist for unquoted, code-less short directives targeting ONLY pending `decision` callbacks.
 * Never matches long sentences, new questions (containing `?`/`？`), vague acknowledgements ("好"/"嗯"/"ok"),
 * or bypasses Sentinel 4-digit code requirements for `approval`/`permission`.
 */
export function isExplicitShortDecisionDirective(text: string): boolean {
  const clean = (text ?? "").trim().replace(/[。！!]+$/u, "").trim();
  if (clean.length < 2 || clean.length > 16) return false;
  if (/[？?\n]/u.test(clean)) return false;
  return EXPLICIT_SHORT_DECISION_DIRECTIVE_RE.test(clean);
}

const EXPLICIT_ESCALATE_HEADER_RE =
  /(?:^|\n)\s*(?:[-*•>#]\s*)?(?:\*\*|__)?\[ESCALATE\](?:\*\*|__)?/iu;

const EXPLICIT_NO_ACTION_NEEDED_RE =
  /(?:无需回复|不用回复|不必回复|无需老板(?:拍板|确认|批示|操作|处理)|无需(?:额外)?(?:拍板|确认|审批|操作|处理)|不需要(?:回复|拍板|确认|审批|操作)|仅供知悉|仅供参考|仅作同步|仅作汇报|当前无待办|无待拍板|暂无待拍板)/iu;

const CONDITIONAL_DEFAULT_BRANCH_RE =
  /(?:^|[，,；;：:\s])(?:若|如果|假如|如(?:按|选|维持|采用|保持|继续|不|无需)|否则|不回复则|默认(?:按|走|执行|采用|维持)|按现状|维持现状)/u;

const GOVERNANCE_REPORT_RE =
  /(?:已记入|已入账|已落盘|已写入|已归档|已同步|已更新|已闭环|已完成交付|已热重载生效|已全部通过|已上线闭环|已生效|已记录至|已补充至|已纳入|铁律|规范|治理汇报|规则已|制度已|原则如下|ADR-\d+[^\n]{0,20}(?:已|落盘|入账|记入|生效))/iu;

const DIRECT_DECISION_REQUEST_RE =
  /(?:(?:请|麻烦|烦请)(?:老板|您|你)?(?:拍板|批示|定夺|选择方案|选择|选一下|定一下|确认一下|(?:一键|先|帮忙|协助)?确认|选\s*[A-Za-z1-9]|决定(?:是否|选)|确认\s*是否(?:开启|执行|合并|上线|推送|删除|发送|批准|放行|继续|按|采用|一并|纳入|调整|同步|保留|启用|关闭))|(?:请|麻烦|烦请)(?:老板|您|你)?(?:直接|先)?回复\s*(?:[^。！？!?\n]{0,12}?)?(?:[「『"“']?(?:方案|选项|选\s*[A-Za-z1-9]|[A-D](?:\s*[/或还是]\s*[A-D])?|确认|同意)|确认|选择)|(?:请|麻烦)?(?:老板|您|你)(?:看|看看|确认|决定)?是否需要|(?:请|麻烦|烦请)(?:老板|您|你)?(?:在|从)[^。！？!?\n]{0,16}(?:选|挑|拍板|确认)|批复后\s*(?:立刻|立即|马上|即刻|即|再)?(?:启动|执行|推进|落地|实施|开工|上线|发布)|是否同意|你看选哪个|你选哪个|选哪(?:个|种|套)|按哪个(?:方案|方向)|倾向(?:哪个|哪套|哪边|方案\s*[A-Za-z1-9])|需要(?:你|您|老板)(?:现在|立即|尽快|先|来)?(?:确认|拍板|授权|决定|批示)(?:一下|是否|选|方案|[：:。！？!?]|$)|等待(?:你|您|老板)(?:拍板|批示|确认|定夺|选择))/iu;

const CONDITIONAL_PREMISE_RE = /(?:^|[，,；;：:\s])(?:若|如果|假如|如遇|一旦|万一)/u;

const DEFERRED_FUTURE_CALLBACK_RE =
  /(?:(?:将|会|届时|随后|再)(?:立即|马上|即刻|第一时间)?(?:回传|通知|上报|提交|提醒|触发|发起|请示|汇报)|(?:将|会|届时|随后|再)\s*(?:立即|马上|即刻|第一时间)?$)/u;

const PURE_DISPATCH_ACK_RE =
  /(?:已(?:立即|即刻|马上|按(?:方案\s*[A-Za-z1-9]|指示|批示|增量))?(?:派发|下发|转交|移交|分派|调度)|收到[^\n。！？!?]{0,20}(?:批示|指示|确认|回复)[，,、\s]*(?:已|正在)[^\n。！？!?]{0,20}(?:派发|推进|执行|落地|启动)|已在途(?:执行|处理|推进)|已按(?:方案\s*[A-Za-z1-9]|增量派发|原计划)(?:执行|推进|启动))/iu;

const PURE_DISPATCH_FOLLOWUP_RE =
  /(?:(?:结果|执行|处理|核查|实测|完工|回传)[^\n。！？!?]{0,18}(?:返回后|完成后|出来后|到位后|落地后)[^\n。！？!?]{0,16}(?:汇报|同步|通知|告知|回传)|有结果(?:后)?(?:立即|马上|第一时间)?(?:汇报|同步|通知)|完成后(?:立即|马上|第一时间)?(?:汇报|同步|通知)|正在(?:执行|推进|处理)中|在途执行)/iu;

const TAIL_STRUCTURAL_DECISION_CUE_RE =
  /(?:[？?]|(?:请|麻烦|烦请)(?:老板|您|你)?(?:一键|先|帮忙|协助)?(?:确认|拍板|批示|定夺|回复|选择|选|决定|告知(?:选|是否|倾向))|(?:回复|选)\s*[「『"“']?(?:方案|选项|选\s*[A-Za-z1-9]|[A-D]|确认|同意)|方案\s*[A-D]\s*(?:\/|或|还是|vs\.?)\s*(?:方案\s*)?[A-D]|批复后|确认后\s*(?:立刻|立即|马上|即刻|即|再)?(?:启动|执行|推进|落地|实施|开工|上线)|待(?:您|你|老板)(?:确认|拍板|批示|定夺))/iu;

const META_OR_CONDITIONAL_PREFIX_RE =
  /(?:若|如果|假如|一旦|当|每当|凡|凡是|遇到|未来|以后|后续|涉及|包含|含|出现|触发|关于|针对|对于|误判为|判定为|作为|规范|铁律|原则|规则|禁止|严禁|防止|避免|要求|规定)[^，,。！？!?\n]{0,10}$/u;

const EXPLICIT_OPTION_LABEL_RE =
  /^(?:(?:方案|选项|策略|方向|路径|版本|Option)\s*[A-Za-z1-9一二三四](?:[（(][^）)]{1,48}[）)])?)/iu;

const LETTER_OPTION_LABEL_RE = /^([A-D])[.、:：）)]\s+(\S.+)$/u;

function stripCodeAndQuotedMetaForDecisionCheck(text: string): string {
  let out = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    // T-056: Strip Markdown bold/italic wrappers (**...**, __...__) before matching decision cues
    // so formatted prompts like "请回复 **「方案 A / 方案 B」**" or "请确认 **是否一并纳入**" are never missed.
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/(?<!\w)__([^_\n]+)__(?!\w)/g, "$1")
    .replace(/\*\*/g, "");
  // Strip quoted meta-references preceded by meta-discussion cues (e.g. 含「拍板」「A/B 选项」, 将「请老板批示」写入)
  out = out.replace(
    /(?:含|包含|带有|出现|涉及|遇到|针对|关于|将|把|对|类似|例如|如|比如)\s*(?:[「『"“'《][^」』"”'》\n]{1,64}[」』"”'》]\s*(?:[、,，/或和与]\s*)?)+(?:\s*(?:字样|关键词|短语|模板|示例|规则|规范|铁律|提示|文案|信封))?/gu,
    " ",
  );
  // Strip quoted phrases directly followed by meta-nouns
  out = out.replace(
    /[「『"“'《][^」』"”'》\n]{1,64}[」』"”'》]\s*(?:字样|关键词|短语|模板|示例|规则|规范|铁律|提示|文案|信封)/gu,
    " ",
  );
  return out;
}

function hasDirectDecisionRequest(text: string): boolean {
  const clauses = text
    .split(/[\n。！？!?]+/u)
    .map((c) => c.trim())
    .filter(Boolean);
  for (const clause of clauses) {
    // Check sub-clauses split by commas/semicolons so "如果没问题，请老板拍板" still passes
    // while "未来遇到需要老板拍板的方案" is rejected by the prefix right before the match.
    const re = new RegExp(DIRECT_DECISION_REQUEST_RE.source, "giu");
    let match: RegExpExecArray | null;
    while ((match = re.exec(clause)) !== null) {
      const prefix = clause.slice(Math.max(0, match.index - 18), match.index);
      const localPrefix = prefix.split(/[，,；;：:]/u).pop() ?? prefix;
      if (META_OR_CONDITIONAL_PREFIX_RE.test(localPrefix)) {
        continue;
      }
      // T-059: Exclude whole-clause conditional future commitments like
      // "若满额将立即回传请您确认撤单" or "如遇异常，届时会再通知您确认".
      const fullBeforeMatch = clause.slice(0, match.index);
      if (
        CONDITIONAL_PREMISE_RE.test(fullBeforeMatch) &&
        DEFERRED_FUTURE_CALLBACK_RE.test(fullBeforeMatch)
      ) {
        continue;
      }
      // Also guard against descriptive nouns after "需要老板拍板的..." (e.g. "需要老板拍板的事项/场景/规则")
      const after = clause.slice(match.index + match[0].length, match.index + match[0].length + 8);
      if (/^的(?:事项|场景|情况|规则|规范|选项|方案|汇报|提醒|推送|消息)/u.test(after)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/**
 * T-056: Structural tail-cue check used exclusively when ≥2 explicit options are already present
 * and there is no unconditional "no reply / no action" veto.
 */
function hasTailDecisionCue(tailText: string): boolean {
  if (!tailText.trim()) return false;
  if (hasDirectDecisionRequest(tailText)) return true;

  const clauses = tailText
    .split(/[\n。！!]+/u)
    .map((c) => c.trim())
    .filter(Boolean);
  for (const clause of clauses) {
    if (GOVERNANCE_REPORT_RE.test(clause) && !/[？?]/u.test(clause)) {
      continue;
    }
    const re = new RegExp(TAIL_STRUCTURAL_DECISION_CUE_RE.source, "giu");
    let match: RegExpExecArray | null;
    while ((match = re.exec(clause)) !== null) {
      const prefix = clause.slice(Math.max(0, match.index - 18), match.index);
      const localPrefix = prefix.split(/[，,；;：:]/u).pop() ?? prefix;
      if (META_OR_CONDITIONAL_PREFIX_RE.test(localPrefix)) {
        continue;
      }
      const after = clause.slice(match.index + match[0].length, match.index + match[0].length + 8);
      if (/^的(?:事项|场景|情况|规则|规范|选项|方案|汇报|提醒|推送|消息)/u.test(after)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

const STRONG_MISROUTE_PHRASE_RE =
  /(?:被?误路由|路由(?:有误|错[了误]|偏差|跑偏)|派错(?:了|项目|公司|目录|工单)|分流(?:有误|错[了误])|错派(?:到|至|给)|走偏(?:到|至))/iu;

const DIRECT_THIS_REQUEST_MISROUTED_RE =
  /(?:本次|该|此|这条|当前)(?:请求|任务|指令|工单|消息).{0,20}(?:被?误路由|派错|错派|分流(?:有误|错[了误])|路由(?:有误|错[了误]))/iu;

const OUT_OF_SCOPE_REJECTION_RE =
  /(?:非本(?:项目|公司|仓库|系统|部门)(?:业务|职责|范围)?|不属于本(?:项目|公司|仓库|系统)|不在本(?:项目|公司|仓库)(?:职责|范围)内|本(?:项目|公司)不负责|未作越界查改|无权越界|不归本(?:项目|公司)管)/iu;

const REROUTE_SUGGESTION_RE =
  /(?:请\s*(?:Paseo\s*Bot|管家)?\s*(?:改派|转发|转交|重新(?:路由|分流|派发))|建议(?:改派|转发|转交|移交)(?:至|到|给)?|应(?:由|该)(?:改派|转交|转发|移交)?(?:至|到|给)|请(?:改派|转发|转交|移交)(?:至|到|给)|(?:改派|转发|转交|移交)(?:至|到|给)对应(?:项目|公司|工作区))/iu;

const GENERIC_REROUTE_PLACEHOLDERS = new Set([
  "对应项目",
  "目标项目",
  "相关项目",
  "其他项目",
  "对应公司",
  "目标公司",
  "对应工作区",
  "对应项目组",
  "对应仓库",
  "paseo bot",
  "paseobot",
  "管家",
  "通用管家",
]);

/**
 * T-051: High-confidence detector for downstream Lead replies rejecting a misrouted request
 * (e.g. "本次请求被误路由到了 AlphaProject，非本项目业务，未作越界查改，请 Paseo Bot 改派至对应项目核查").
 * Deliberately rejects completion/governance reports discussing routing bugfixes.
 */
export function detectMisroutedRejection(text: string): boolean {
  const clean = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean || clean.length < 8) return false;

  const stripped = stripCodeAndQuotedMetaForDecisionCheck(clean);
  if (!stripped.trim()) return false;

  const hasStrongMisroute = STRONG_MISROUTE_PHRASE_RE.test(stripped);
  const hasDirectMisroute = DIRECT_THIS_REQUEST_MISROUTED_RE.test(stripped);
  const hasOutOfScope = OUT_OF_SCOPE_REJECTION_RE.test(stripped);
  const hasRerouteSuggestion = REROUTE_SUGGESTION_RE.test(stripped);

  if (hasOutOfScope && hasRerouteSuggestion) return true;
  if (hasStrongMisroute && (hasOutOfScope || hasRerouteSuggestion || hasDirectMisroute)) {
    return true;
  }
  return false;
}

export interface RerouteTargetHints {
  targets: string[];
  agentIds: string[];
}

/**
 * T-051: Extract candidate target project paths/names and optional Lead/Agent IDs from a
 * misrouted rejection reply, excluding the rejecting project's own cwd/names.
 */
export function extractRerouteTargetHints(
  text: string,
  opts?: {
    excludeCwds?: readonly string[];
    excludeNames?: readonly string[];
  },
): RerouteTargetHints {
  const clean = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean) return { targets: [], agentIds: [] };

  const excludedLower = new Set<string>();
  for (const rawCwd of opts?.excludeCwds ?? []) {
    const trimmed = (rawCwd ?? "").trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed).toLowerCase();
    excludedLower.add(trimmed.toLowerCase());
    excludedLower.add(resolved);
    const base = path.basename(resolved).toLowerCase();
    if (base) excludedLower.add(base);
  }
  for (const rawName of opts?.excludeNames ?? []) {
    const trimmed = (rawName ?? "").trim().toLowerCase();
    if (trimmed) excludedLower.add(trimmed);
  }

  const isExcluded = (candidate: string): boolean => {
    const norm = candidate.trim().toLowerCase();
    if (!norm || norm.length < 2) return true;
    if (GENERIC_REROUTE_PLACEHOLDERS.has(norm)) return true;
    if (/^(?:对应|目标|相关|其他)(?:项目|公司|工作区|仓库|项目组|负责人)/.test(norm)) return true;
    if (excludedLower.has(norm)) return true;
    if (norm.startsWith("/") || norm.startsWith("~/")) {
      const base = path.basename(norm).toLowerCase();
      if (excludedLower.has(base)) return true;
    }
    for (const ex of excludedLower) {
      if (ex.length >= 4 && (norm === ex || norm.includes(ex) || ex.includes(norm))) {
        return true;
      }
    }
    return false;
  };

  const targets: string[] = [];
  const seenTargets = new Set<string>();
  const pushTarget = (raw: string | undefined) => {
    const cleaned = (raw ?? "")
      .trim()
      .replace(/^[`"'「《【(\[]+|[`"'」》】)\],，。；;:：]+$/gu, "")
      .trim();
    if (!cleaned || isExcluded(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seenTargets.has(key)) return;
    seenTargets.add(key);
    targets.push(cleaned);
  };

  const agentIds: string[] = [];
  const seenIds = new Set<string>();
  const pushAgentId = (raw: string | undefined) => {
    const cleaned = (raw ?? "").trim().toLowerCase();
    if (!cleaned || seenIds.has(cleaned)) return;
    seenIds.add(cleaned);
    agentIds.push(cleaned);
  };

  const rerouteVerbRe =
    /(?:改派|转发|转交|移交|重派|重新(?:路由|分流|派发)|交由|交给|派给|路由)(?:至|到|给)?/giu;
  const windows: string[] = [];
  for (const m of clean.matchAll(rerouteVerbRe)) {
    const start = (m.index ?? 0) + m[0].length;
    windows.push(clean.slice(start, start + 140));
  }

  const pathRe = /(?:~\/|\/Users\/|\/home\/|\/opt\/|\/var\/|\/private\/)[^\s,，。；;'"`（）()\]】]+/g;
  const quotedNameRe =
    /(?:`([^`\n]{2,64})`|「([^」\n]{2,48})」|《([^》\n]{2,48})》|"([^"\n]{2,48})"|\*\*([^*\n]{2,48})\*\*)/g;
  const agentIdRe =
    /(?:agent(?:Id)?|lead(?:\s*id)?|会话(?:\s*id)?)\s*[:：]?\s*`?([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)`?/gi;

  for (const win of windows) {
    for (const pm of win.matchAll(pathRe)) {
      pushTarget(pm[0]);
    }
    for (const qm of win.matchAll(quotedNameRe)) {
      const val = qm[1] || qm[2] || qm[3] || qm[4] || qm[5];
      if (!val) continue;
      if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i.test(val.trim())) {
        pushAgentId(val);
      } else {
        pushTarget(val);
      }
    }
    for (const am of win.matchAll(agentIdRe)) {
      pushAgentId(am[1]);
    }
  }

  return { targets, agentIds };
}

/**
 * T-055: Distinguish unconditional "no action / no reply needed" vetoes (e.g. "本条仅作同步，无需回复")
 * from conditional default-branch clauses inside an A/B decision prompt (e.g. "若按现状执行方案 B 则本项已闭环，无需额外操作").
 */
function hasUnconditionalNoActionVeto(text: string): boolean {
  const segments = text
    .split(/[\n。！？!?；;]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of segments) {
    const re = new RegExp(EXPLICIT_NO_ACTION_NEEDED_RE.source, "giu");
    let match: RegExpExecArray | null;
    while ((match = re.exec(seg)) !== null) {
      const before = seg.slice(0, match.index);
      if (CONDITIONAL_DEFAULT_BRANCH_RE.test(before)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/**
 * Detect whether a downstream agent reply explicitly asks the owner to make a decision / pick an option.
 * T-042: Strictly requires an actual decision request / question / line-start `[ESCALATE]` envelope,
 * rejecting declarative governance reports, recorded rules, or "无需回复/无需确认" summaries.
 * T-051: Misrouted rejection replies are handled by zero-confirmation auto-rerouting and MUST NOT trigger pending decisions.
 * T-055: When ≥2 explicit options + direct decision invitation are present, conditional default-branch clauses
 * (e.g. "若按现状执行方案 B 则本项已闭环，无需额外操作") must NOT falsely veto capture.
 */
const USER_DIY_ADVICE_SIGNAL_RE =
  /(?:你可以|建议你|如果你(?:想|必须|打算|要)|自己买|官网买|线下买|渠道买|礼品卡|刷信用卡|实体店|直接去买|自己操作)/iu;

const AGENT_CONTINUATION_CUE_RE =
  /(?:请(?:老板|您|你)?(?:拍板|批示|定夺|回复|确认)|批复后|确认后|选\s*[A-D]|方案\s*[A-D]\s*(?:\/|或|还是)|授权|放行|派发|启动|上线|发布)/iu;

export function detectPendingDecisionFromReply(text: string): boolean {
  const clean = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean || clean.length < 8) return false;
  if (detectMisroutedRejection(clean)) return false;

  const stripped = stripCodeAndQuotedMetaForDecisionCheck(clean);
  if (!stripped.trim()) return false;

  const hasExplicitEscalate = EXPLICIT_ESCALATE_HEADER_RE.test(stripped);

  // Separate non-option narrative lines so an option description like "方案 A：自动执行无需确认"
  // does not falsely veto a real decision request.
  const nonOptionText = stripped
    .split("\n")
    .filter((line) => {
      const norm = line
        .trim()
        .replace(/^(?:[-*+•·>]|\d+\.)\s+/u, "")
        .replace(/^#{1,6}\s+/, "")
        .replace(/\*\*|__/g, "")
        .trim();
      return !EXPLICIT_OPTION_LABEL_RE.test(norm) && !LETTER_OPTION_LABEL_RE.test(norm);
    })
    .join("\n");

  const hasDirectRequest = hasDirectDecisionRequest(stripped);
  const extractedOptions = extractDecisionOptions(clean);
  const hasMultipleOptions = extractedOptions.options.length >= 2;
  const tailNonOptionLines = nonOptionText
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-4)
    .join("\n");
  const hasTailCue = hasTailDecisionCue(tailNonOptionLines);
  const hasUnconditionalVeto = hasUnconditionalNoActionVeto(nonOptionText);
  const hasStructuralMultiOptionDecision =
    hasMultipleOptions && hasTailCue && !hasUnconditionalVeto;

  // Explicit "no action / no reply needed" in the main narrative vetoes pending-decision capture
  // unless it is purely a conditional default branch alongside ≥2 options + decision cue,
  // or an explicit [ESCALATE] envelope also asks the owner directly.
  if (EXPLICIT_NO_ACTION_NEEDED_RE.test(nonOptionText)) {
    const isConditionalOnlyWithOptions =
      hasMultipleOptions && (hasDirectRequest || hasTailCue) && !hasUnconditionalVeto;
    if (!isConditionalOnlyWithOptions && (!hasExplicitEscalate || !hasDirectRequest)) {
      return false;
    }
  }

  if (hasExplicitEscalate) {
    return true;
  }

  if (hasStructuralMultiOptionDecision) {
    // T-090 (ISS-014): Filter pure user-DIY advice lists (e.g. "方案 1 / 方案 2 / 方案 3" shopping tips)
    if (
      !hasDirectRequest &&
      USER_DIY_ADVICE_SIGNAL_RE.test(stripped) &&
      !AGENT_CONTINUATION_CUE_RE.test(tailNonOptionLines)
    ) {
      return false;
    }
    return true;
  }

  if (!hasDirectRequest) {
    return false;
  }

  // T-059: Hard guardrail for pure dispatch acknowledgments without [ESCALATE] or ≥2 explicit options
  // (e.g. "已立即派发实盘执行组按方案 B 执行…", "收到两项批示，已按增量派发推进…结果返回后汇报").
  if (!hasMultipleOptions && PURE_DISPATCH_ACK_RE.test(nonOptionText)) {
    const tailTwoLines = nonOptionText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-2)
      .join("\n");
    if (PURE_DISPATCH_FOLLOWUP_RE.test(nonOptionText) || !hasDirectDecisionRequest(tailTwoLines)) {
      return false;
    }
  }

  // If the text is predominantly a governance/completion report (e.g. [HANDOFF]/[GATE]/已记入/规范/铁律)
  // AND the direct request is NOT in the final asking segment, treat it as declarative reporting.
  if (GOVERNANCE_REPORT_RE.test(nonOptionText)) {
    const tailLines = nonOptionText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-3)
      .join("\n");
    if (!hasDirectDecisionRequest(tailLines)) {
      return false;
    }
  }

  return true;
}

export interface ExtractedDecisionOptions {
  options: string[];
  recommendation?: string;
}

function cleanDecisionLine(line: string): string {
  return line
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\s*>\s?/, "")
    .replace(/^(?:[-*+•·]|\d+[.、)])\s+(?:\[[ xX]\]\s+)?/u, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^(?:[-*+•·]|\d+[.、)])\s+(?:\[[ xX]\]\s+)?/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function clipSingleLine(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, Math.max(16, maxChars - 1));
  const minBreak = Math.floor(slice.length * 0.6);
  let cut = -1;
  for (let i = slice.length - 1; i >= minBreak; i -= 1) {
    if (/[。！？!?；;，,、\s]/u.test(slice[i])) {
      cut = i + (/[。！？!?]/u.test(slice[i]) ? 1 : 0);
      break;
    }
  }
  const out = (cut >= minBreak ? slice.slice(0, cut) : slice)
    .trimEnd()
    .replace(/[：:，,、；;]+$/, "")
    .trimEnd();
  return /[。！？!?…]$/.test(out) ? out : `${out}…`;
}

/**
 * T-042: Extract explicit option lines (方案 A / 方案 B / 选项 1 / Option A / A. B.)
 * and optional recommendation line from a pending-decision reply so options are never lost.
 */
export function extractDecisionOptions(rawText: string): ExtractedDecisionOptions {
  const normalized = (rawText ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/```[\s\S]*?```/g, "\n")
    .trim();
  if (!normalized) return { options: [] };

  const rawLines = normalized.split("\n");
  const explicitOptions: string[] = [];
  const letterOptions: Array<{ letter: string; text: string }> = [];
  let recommendation: string | undefined;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = cleanDecisionLine(rawLines[i]);
    if (!line) continue;
    if (/^---+$|^\*\*\*+$/.test(line)) continue;
    if (line.startsWith("|") && line.endsWith("|")) continue;

    // Handle multiple inline options on a single line, e.g.:
    // "方案 A：立即灰度上线；方案 B：明天上午发布。请老板拍板选 A 还是选 B。"
    const inlineParts = line
      .split(/(?=(?:方案|选项|Option)\s*[A-Za-z1-9一二三四](?:[（(][^）)]{1,48}[）)])?\s*[：:])/iu)
      .map((p) => p.trim())
      .filter(Boolean);
    if (
      inlineParts.length >= 2 &&
      inlineParts.every((p) => EXPLICIT_OPTION_LABEL_RE.test(p))
    ) {
      for (const part of inlineParts) {
        const trimmed = part
          .replace(/[；;。\s]*?(?:请(?:老板|你)?(?:拍板|批示|定夺|选择|选\s*[A-Za-z1-9])[^。！？!?]*[。！？!?]?|你看选哪个[？?]?)$/iu, "")
          .replace(/[；;]+$/, "")
          .trim();
        if (trimmed) explicitOptions.push(trimmed);
      }
      continue;
    }

    if (EXPLICIT_OPTION_LABEL_RE.test(line)) {
      let combined = line;
      // If this line is just a heading like "方案 A（推荐 · ...）：" without a body, merge next descriptive line(s)
      const afterLabel = line.replace(EXPLICIT_OPTION_LABEL_RE, "").replace(/^[：:\-\s]+/, "").trim();
      if (!afterLabel && i + 1 < rawLines.length) {
        for (let look = i + 1; look <= Math.min(i + 2, rawLines.length - 1); look += 1) {
          const nextLine = cleanDecisionLine(rawLines[look]);
          if (!nextLine) continue;
          if (
            !EXPLICIT_OPTION_LABEL_RE.test(nextLine) &&
            !LETTER_OPTION_LABEL_RE.test(nextLine) &&
            !/^(?:决策落盘路径|触发原因|关键背景)[：:]/u.test(nextLine)
          ) {
            combined = `${line.replace(/[：:\s]+$/, "")}：${nextLine}`;
            i = look;
          }
          break;
        }
      }
      explicitOptions.push(combined);
      continue;
    }

    const letterMatch = LETTER_OPTION_LABEL_RE.exec(line);
    if (letterMatch) {
      letterOptions.push({ letter: letterMatch[1].toUpperCase(), text: line });
      continue;
    }

    if (
      !recommendation &&
      /^(?:推荐(?:方案|选项)?|建议(?:选择|采用)?|我的建议)[：:]/u.test(line)
    ) {
      recommendation = line;
    }
  }

  let options = explicitOptions;
  if (options.length === 0 && letterOptions.length >= 2) {
    const distinctLetters = new Set(letterOptions.map((item) => item.letter));
    if (distinctLetters.size >= 2) {
      options = letterOptions.map((item) => item.text);
    }
  }

  // Deduplicate identical option lines while preserving order
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const opt of options) {
    const key = opt.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(opt);
  }

  return {
    options: deduped.slice(0, 6),
    ...(recommendation ? { recommendation } : {}),
  };
}

const MULTI_OPTION_QUESTION_RE =
  /(?:方案\s*A\s*(?:vs\.?|VS\.?|还是|或|\/)\s*(?:方案\s*)?B|选\s*A\s*(?:还是|或|\/)\s*(?:选\s*)?B|你看选哪个|你选哪个|选哪(?:个|种|套)|按哪个(?:方案|方向))/iu;

/**
 * T-042: Build a concise yet complete pending-decision summary that ALWAYS preserves:
 * 1) concise context/trigger background,
 * 2) every extracted option line (e.g. 方案 A（推荐） / 方案 B), and
 * 3) an unambiguous footer tailored to multi-option choice vs single yes/no approval.
 */
export function buildPendingDecisionSummary(
  rawReply: string,
  shortCode: string,
  opts?: { maxChars?: number; fallbackTitle?: string },
): string {
  const maxChars = Math.max(320, opts?.maxChars ?? 900);
  const clean = (rawReply ?? "").replace(/\r\n/g, "\n").trim();
  const singleApprovalFooter = `回「确认 ${shortCode}」批准执行，回「取消」中止。`;
  const multiOptionFooter = `直接回「选A」或「选B」（多条待办时可附短码，如「选A ${shortCode}」），回「取消」中止。`;

  if (!clean) {
    const base = (opts?.fallbackTitle || "有事项待你拍板").trim();
    return `${base}\n\n${singleApprovalFooter}`;
  }

  const { options, recommendation } = extractDecisionOptions(clean);
  const isMultiOption = options.length >= 2 || MULTI_OPTION_QUESTION_RE.test(clean);
  const footer = isMultiOption ? multiOptionFooter : singleApprovalFooter;

  // Extract concise narrative/context lines (excluding option lines, pure envelope headers, and boilerplate footers)
  const narrativeLines: string[] = [];
  for (const rawLine of clean.replace(/```[\s\S]*?```/g, "\n").split("\n")) {
    const line = cleanDecisionLine(rawLine);
    if (!line) continue;
    if (/^---+$|^\*\*\*+$/.test(line)) continue;
    if (line.startsWith("|") && line.endsWith("|")) continue;
    if (EXPLICIT_OPTION_LABEL_RE.test(line) || LETTER_OPTION_LABEL_RE.test(line)) continue;
    if (/^(?:决策落盘路径|落盘路径)[：:]/u.test(line)) continue;
    if (/^(?:请(?:老板|你)?(?:批示|拍板)(?:选\s*A\s*(?:或|还是)\s*B)?[。！？!?]?)$/iu.test(line)) {
      continue;
    }
    const strippedHeader = line
      .replace(/^\[ESCALATE\]\s*(?:升级请求董事会（老板）拍板\s*[·：:]?\s*)?/iu, "")
      .trim();
    if (!strippedHeader) continue;
    narrativeLines.push(strippedHeader);
  }

  if (options.length > 0) {
    // Prioritize trigger reason / key background, keeping context tight so all options fit comfortably
    const bgCandidates = narrativeLines.filter(
      (l) => !recommendation || l !== recommendation,
    );
    const preferredBg = bgCandidates.filter((l) =>
      /^(?:触发原因|关键背景|背景|问题|摘要)[：:]/u.test(l),
    );
    const chosenBgLines = (preferredBg.length > 0 ? preferredBg : bgCandidates).slice(0, 2);
    const bgBudget = Math.min(180, Math.floor((maxChars - footer.length - 4) * 0.28));
    const bgText = chosenBgLines.length > 0
      ? clipSingleLine(chosenBgLines.join(" "), bgBudget)
      : clipSingleLine(opts?.fallbackTitle || "以下方案待你拍板：", bgBudget);

    const hasInlineRecommendation = options.some((o) => /(?:推荐|建议|recommended)/iu.test(o));
    const recLine =
      !hasInlineRecommendation && recommendation
        ? clipSingleLine(recommendation, 100)
        : undefined;

    const reserved =
      bgText.length +
      2 +
      footer.length +
      2 +
      (recLine ? recLine.length + 1 : 0) +
      options.length * 4;
    const perOptionBudget = Math.max(
      70,
      Math.min(220, Math.floor(Math.max(160, maxChars - reserved) / options.length)),
    );
    const formattedOptions = options.map((opt) => `· ${clipSingleLine(opt, perOptionBudget)}`);
    const middleLines = recLine ? [...formattedOptions, recLine] : formattedOptions;

    return `${bgText}\n\n${middleLines.join("\n")}\n\n${footer}`;
  }

  // No explicit multi-option list: preserve the core question/context up to 360 chars + footer
  const bodyBudget = Math.min(360, maxChars - footer.length - 4);
  const bodyText = clipSingleLine(
    narrativeLines.slice(0, 3).join(" ") || opts?.fallbackTitle || clean,
    bodyBudget,
  );
  return `${bodyText}\n\n${footer}`;
}

/**
 * T-046 / ADR-015: Build concise WeChat / chat push copy with a 24h Magic Approval Link
 * when `approvalPublicBaseUrl` is configured, keeping lightweight text fallback cues.
 */
export function buildMagicLinkApprovalPushText(input: {
  sourceGroup: string;
  title: string;
  linkUrl: string;
  shortCode: string;
  optionLabels?: readonly string[];
  options?: ReadonlyArray<{ label: string; description?: string }>;
  fallbackSummary?: string;
  kind: "approval" | "decision" | "permission";
}): string {
  const group = (input.sourceGroup || "项目组").trim();
  const rawTitle = (input.title || "").replace(/^(?:待你拍板|待确认)[：:]\s*/u, "").trim();

  const normalizeKey = (s: string) => s.toLowerCase().replace(/[\s·•\-—–()（）\[\]【】]/g, "");
  const isDuplicateTitle =
    !rawTitle ||
    normalizeKey(rawTitle) === normalizeKey(group) ||
    (normalizeKey(group).length >= 3 && normalizeKey(rawTitle) === normalizeKey(group).replace(/项目组$/, ""));

  const COLLOQUIAL_EXCLAMATION_LEAD_RE =
    /^(?:完全可以|简直是?绝配|这直接帮我们|一针见血|太好了|没问题|好主意|收到|明白|了解|好的|是的|没错|太棒了|非常赞|很有道理)/u;

  let effectiveTitle = rawTitle;
  if (isDuplicateTitle && input.fallbackSummary?.trim()) {
    const normalizedSummary = input.fallbackSummary.replace(/\r\n/g, "\n");
    const headingMatch = /^\s*#{1,4}\s+([^\n]+)/m.exec(normalizedSummary);
    const headingCandidate = headingMatch?.[1]
      ?.replace(/^\s*>\s?/, "")
      .replace(/[*`#]/g, "")
      .trim();
    const sentences = normalizedSummary
      .split(/\n|[。！？!?]/u)
      .map((s) => s.replace(/^\s*>\s?/, "").replace(/[*`#]/g, "").trim())
      .filter((s) => s.length >= 4 && normalizeKey(s) !== normalizeKey(group));
    const substantiveSentence =
      (headingCandidate &&
      headingCandidate.length >= 4 &&
      normalizeKey(headingCandidate) !== normalizeKey(group) &&
      !COLLOQUIAL_EXCLAMATION_LEAD_RE.test(headingCandidate)
        ? headingCandidate
        : undefined) ??
      sentences.find((s) => !COLLOQUIAL_EXCLAMATION_LEAD_RE.test(s)) ??
      sentences[0];
    if (substantiveSentence) {
      effectiveTitle =
        substantiveSentence.length > 28
          ? `${substantiveSentence.slice(0, 27).trimEnd()}…`
          : substantiveSentence;
    } else {
      effectiveTitle = "";
    }
  } else if (isDuplicateTitle) {
    effectiveTitle = "";
  }

  const structuredOptions: Array<{ label: string; description?: string }> =
    input.options && input.options.length > 0
      ? input.options
          .filter((o) => Boolean(o?.label?.trim()))
          .slice(0, 4)
          .map((o) => ({
            label: o.label.trim(),
            description: (o.description ?? "")
              .replace(/\r\n/g, " ")
              .replace(/(?:^|\n)\s*>\s?/g, " ")
              .replace(/[*`#]/g, "")
              .replace(/\s+/g, " ")
              .trim(),
          }))
      : (input.optionLabels ?? [])
          .filter(Boolean)
          .slice(0, 4)
          .map((label) => ({ label: label.trim() }));

  const isMulti = structuredOptions.length >= 2;
  const titleSuffix = effectiveTitle ? `：${effectiveTitle}` : "";
  const isNumericOptions =
    isMulti &&
    structuredOptions.every((o) => /^(?:方案|选项|Option)\s*[1-9]/iu.test(o.label));

  const lines: string[] = [];
  if (isMulti) {
    lines.push(`${group}有 ${structuredOptions.length} 个方案待你拍板${titleSuffix}`);
    for (const opt of structuredOptions) {
      if (opt.description) {
        const desc =
          opt.description.length > 56
            ? `${opt.description.slice(0, 55).trimEnd()}…`
            : opt.description;
        lines.push(`· ${opt.label}：${desc}`);
      } else {
        lines.push(`· ${opt.label}`);
      }
    }
    lines.push(`详情与一键决策（24小时有效）：${input.linkUrl}`);
    lines.push(
      isNumericOptions
        ? `也可直接回「选1」/「选2」（附短码如「选1 ${input.shortCode}」）或「取消」。`
        : `也可直接回「选A」/「选B」（附短码如「选A ${input.shortCode}」）或「取消」。`,
    );
  } else {
    lines.push(`${group}有一项审批待你确认${titleSuffix}`);
    lines.push(`详情与一键决策（24小时有效）：${input.linkUrl}`);
    lines.push(`也可直接回「确认 ${input.shortCode}」批准执行，或回「取消」拒绝。`);
  }
  return lines.join("\n");
}
