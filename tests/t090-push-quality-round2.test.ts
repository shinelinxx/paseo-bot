import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";
import { parseStructuredDecisionOptions } from "../server/approval-links.ts";
import { formatPlainTextForBridge, stripBotRequestTags } from "../server/bridge.ts";
import {
  buildMagicLinkApprovalPushText,
  detectPendingDecisionFromReply,
  extractDecisionOptions,
} from "../server/decision-detector.ts";
import { ProactiveEngine, formatFriendlyAgentError } from "../server/engine.ts";
import {
  classifyMessageTier,
  evaluateWorkerTurnForStream,
  extractInlineLinksFromMarkdown,
  formatProactiveBubbleText,
  isPlaceholderWorkerReply,
  normalizeBarePosixLinksInMarkdown,
} from "../server/router.ts";
import { BotStateStore } from "../server/storage.ts";

test("T-090 (ISS-013): placeholder detector & BotStateStore.load purge historical '已处理完毕。' and persist", async () => {
  assert.equal(isPlaceholderWorkerReply("已处理完毕。"), true);
  assert.equal(isPlaceholderWorkerReply("任务已触发并处理。"), true);
  assert.equal(isPlaceholderWorkerReply("已完成排查，发现 1 条异常告警。"), false);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t090-storage-"));
  try {
    const statePath = path.join(tmpDir, "state.json");
    const seed = {
      messages: [
        {
          id: "msg_placeholder_1",
          createdAt: "2026-12-06T17:03:42Z",
          role: "assistant",
          kind: "proactive",
          status: "done",
          text: "已处理完毕。",
        },
        {
          id: "msg_placeholder_2",
          createdAt: "2026-12-07T13:00:45Z",
          role: "assistant",
          kind: "proactive",
          status: "done",
          text: "任务已触发并处理。",
        },
        {
          id: "msg_real_1",
          createdAt: "2026-12-07T13:05:00Z",
          role: "assistant",
          kind: "proactive",
          status: "done",
          text: "巡检发现 1 项磁盘告警，请尽快处理。",
        },
      ],
      triggers: [],
      approvals: [],
      workers: [],
    };
    await fs.writeFile(statePath, JSON.stringify(seed, null, 2), "utf8");

    const store = new BotStateStore(tmpDir);
    const loaded = await store.load();
    assert.equal(loaded.messages.length, 1);
    assert.equal(loaded.messages[0].id, "msg_real_1");

    // Verify pruned state was persisted back to disk immediately
    const persisted = JSON.parse(await fs.readFile(statePath, "utf8")) as {
      messages: Array<{ id: string }>;
    };
    assert.equal(persisted.messages.length, 1);
    assert.equal(persisted.messages[0].id, "msg_real_1");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-090 (ISS-013): formatFriendlyAgentError strips raw 503 JSON headers and classifies transient errors", () => {
  const raw503 =
    'API Error: 503 Service temporarily unavailable {"responseHeaders":{"cf-ray":"abc123","alt-svc":"h3=:443","content-type":"application/json","x-request-id":"req_999"},"body":{"error":"upstream overloaded"}}';
  const res503 = formatFriendlyAgentError(raw503);
  assert.equal(res503.isTransient, true);
  assert.equal(res503.fingerprint, "http_503");
  assert.ok(!res503.text.includes("responseHeaders"));
  assert.ok(!res503.text.includes("cf-ray"));
  assert.ok(res503.text.includes("503"));

  const resCredits = formatFriendlyAgentError("Your workspace is out of credits");
  assert.equal(resCredits.isTransient, true);
  assert.equal(resCredits.fingerprint, "quota_or_rate_limit");
  assert.ok(resCredits.text.includes("额度不足"));

  const resNormal = formatFriendlyAgentError("TypeError: Cannot read properties of undefined");
  assert.equal(resNormal.isTransient, false);
  assert.ok(resNormal.text.startsWith("执行出错："));
});

test("T-090 (ISS-014): createApproval marks sourceAgentId turn reported to prevent same-turn double push", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t090-approval-"));
  try {
    const store = new BotStateStore(tmpDir);
    const engine = new ProactiveEngine({ store });
    await engine.store.load();

    const item = await engine.createApproval({
      title: "外发测试确认",
      actionSummary: "准备执行一次受控操作，请确认是否放行。",
      riskLevel: "medium",
      followUpPrompt: "继续执行。",
      cwd: tmpDir,
      sourceAgentId: "agent_real_lead_01",
    });
    assert.ok(item.id.startsWith("apr_"));

    const reportedSet = (engine as unknown as { reportedTurnAgents: Set<string> }).reportedTurnAgents;
    assert.equal(reportedSet.has("agent_real_lead_01"), true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-090 (ISS-014): long bracketed option labels (>16 chars), <scratch> angle brackets, colloquial titles, and DIY advice filtering", () => {
  const longBracketReply = [
    "这直接帮我们一针见血锁死了根因！",
    "### 部署合并策略选择",
    "方案 A（推荐 · 合并已批 T-063，仅 1 次重载）：",
    "同时发布两个改动并只重载一次，保留 <scratch> 校验文件。",
    "方案 B（备选 · 仅切 T-054，暂不动 T-063）：",
    "先上线低风险改动，观察 24 小时后再推剩余部分。",
    "请老板拍板选 A 还是选 B。",
  ].join("\n");

  assert.equal(detectPendingDecisionFromReply(longBracketReply), true);
  const extracted = extractDecisionOptions(longBracketReply);
  assert.equal(extracted.options.length, 2);
  assert.ok(extracted.options[0].includes("同时发布两个改动"));
  assert.ok(extracted.options[0].includes("<scratch>"));

  const structured = parseStructuredDecisionOptions(extracted.options);
  assert.equal(structured.length, 2);
  assert.equal(structured[0].label, "方案 A（推荐）");
  assert.ok(structured[0].description.includes("同时发布两个改动"));
  assert.ok(structured[0].description.includes("<scratch>"));

  const pushText = buildMagicLinkApprovalPushText({
    sourceGroup: "研发项目组",
    title: "研发项目组",
    linkUrl: "https://approve.example.com/a/tok123",
    shortCode: "3539",
    options: structured,
    fallbackSummary: longBracketReply,
    kind: "decision",
  });
  // Must skip colloquial exclamation first sentence and pick the heading/topic
  assert.ok(!pushText.includes("一针见血"));
  assert.ok(pushText.includes("部署合并策略选择"));
  // Must preserve <scratch> closing angle bracket
  assert.ok(pushText.includes("<scratch>"));

  // Numeric options should emit numeric reply footer
  const numericPush = buildMagicLinkApprovalPushText({
    sourceGroup: "运维项目组",
    title: "重启窗口选择",
    linkUrl: "https://approve.example.com/a/tok456",
    shortCode: "4821",
    options: [
      { label: "方案 1（推荐）", description: "今晚 23:00 执行滚动重启" },
      { label: "方案 2", description: "明早 08:00 执行维护重启" },
    ],
    kind: "decision",
  });
  assert.ok(numericPush.includes("选1"));
  assert.ok(numericPush.includes("选2"));

  // Pure user DIY advice list must NOT be misclassified as pending approval
  const diyAdvice = [
    "完全可以，买礼品卡的话你可以参考这几个实操建议：",
    "方案 1：直接在官网买电子卡，刷信用卡还能叠加返现。",
    "方案 2（若必须在实体店买，比如为了刷信用卡 Offer）：去超市收银台购买面值卡。",
    "方案 3：等周末促销渠道买折扣卡。",
    "需要我再帮你看看其他优惠吗？",
  ].join("\n");
  assert.equal(detectPendingDecisionFromReply(diyAdvice), false);
});

test("T-090 (ISS-015): coordinator post-approval dispatch acks stay silent (preserving requestQueue), and Codex --- drafts & empty backticks are cleaned", () => {
  const dispatchWithLink =
    "已立项 T-084（[tasks.md](file:///Users/demo/project/.company/tasks.md)）并派后台研发组规范停用，完成后立即回报确认。";
  const eval1 = evaluateWorkerTurnForStream({
    text: dispatchWithLink,
    title: "项目负责人",
    outcomeKind: "completed",
    pendingCoordinatorReport: true,
    hasActiveUserRequest: true,
  });
  assert.equal(eval1.shouldSync, false);
  assert.equal(eval1.reason, "company_intermediate_turn");

  const dispatchAfterApprove =
    "已收到批准，已按批准指令派发运维组执行，当前状态为发版执行中，尚未确认上线，验收落地后马上回报。";
  const eval2 = evaluateWorkerTurnForStream({
    text: dispatchAfterApprove,
    title: "项目负责人",
    outcomeKind: "completed",
    pendingCoordinatorReport: true,
    hasActiveUserRequest: true,
  });
  assert.equal(eval2.shouldSync, false);

  // Real final completion still syncs
  const realCompletion = "已停用目标触发器并完成运行态双验，插件运行正常。";
  const eval3 = evaluateWorkerTurnForStream({
    text: realCompletion,
    title: "项目负责人",
    outcomeKind: "completed",
    pendingCoordinatorReport: true,
    hasActiveUserRequest: true,
  });
  assert.equal(eval3.shouldSync, true);

  // Strip backtick-wrapped [BOT-REQ:...] without leaving （` `）
  const strippedTag = stripBotRequestTags("任务已完成（`[BOT-REQ:req_abc123]`），请查收。");
  assert.ok(!strippedTag.includes("`"));
  assert.ok(!strippedTag.includes("（）"));
  assert.equal(strippedTag, "任务已完成，请查收。");

  // Strip Codex multi-step --- thinking drafts, collapse excessive blank lines
  const codexDraft = [
    "我会逐笔核对原邮件并排查记录。",
    "---",
    "初查发现有两条疑似重复的账单记录。",
    "---",
    "核对完毕：全部三笔扣款均已自动退回，无需人工干预。\n\n\n\n详情已归档。",
  ].join("\n");
  const formatted = formatProactiveBubbleText(codexDraft);
  assert.ok(formatted.text.startsWith("核对完毕："));
  assert.ok(!formatted.text.includes("我会逐笔核对"));
  assert.ok(!formatted.text.includes("\n\n\n"));
  assert.ok(formatted.details?.includes("我会逐笔核对"));
});

test("T-090 (ISS-016): bare POSIX path links normalize to file://#Lline and degrade cleanly in bridge plainText", () => {
  const md =
    "已更新 [工单看板](/Users/demo/workspace/.company/tasks.md:10) 和 [巡检日志](/Users/demo/workspace/watchdog.log)。";
  const normalized = normalizeBarePosixLinksInMarkdown(md);
  assert.ok(normalized.includes("[工单看板](file:///Users/demo/workspace/.company/tasks.md#L10)"));
  assert.ok(normalized.includes("[巡检日志](file:///Users/demo/workspace/watchdog.log)"));

  const links = extractInlineLinksFromMarkdown(md);
  assert.equal(links.length, 2);
  assert.deepEqual(links[0], {
    label: "工单看板",
    url: "file:///Users/demo/workspace/.company/tasks.md#L10",
    kind: "file",
  });
  assert.deepEqual(links[1], {
    label: "巡检日志",
    url: "file:///Users/demo/workspace/watchdog.log",
    kind: "file",
  });

  const plain = formatPlainTextForBridge(md, "proactive");
  assert.ok(plain.includes("工单看板"));
  assert.ok(plain.includes("巡检日志"));
  assert.ok(!plain.includes("/Users/demo"));
});

test("T-090 (ISS-017): default fastProvider aligns to gemini-4-hydrogen and oral status resolution routes to L1 memory", () => {
  assert.equal(DEFAULT_BOT_SETTINGS.fastProvider, "antigravity/gemini-4-hydrogen");

  // Oral status resolution without question mark or action verb -> L1 memory_or_mute_reply
  const decision1 = classifyMessageTier({
    text: "广发卡的年费我默认交 了。农行金卡的年费也解决了。",
    agentCardTargetCwd: "/Users/demo/card-concierge",
  });
  assert.equal(decision1.tier, "L1");
  assert.equal(decision1.reason, "memory_or_mute_reply");

  // Same topic WITH a question / lookup verb must still route to L2
  const decision2 = classifyMessageTier({
    text: "帮我查一下农行金卡年费解决了吗？",
    agentCardTargetCwd: "/Users/demo/card-concierge",
  });
  assert.equal(decision2.tier, "L2");
  assert.equal(decision2.reason, "tool_or_workspace_action");
});
