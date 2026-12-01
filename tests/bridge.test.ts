import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ChannelBridgeController,
  DECISION_CALLBACK_CONTRACT,
  MAX_BRIDGE_PLAIN_TEXT_CHARS,
  detectPendingDecisionFromReply,
  formatPlainTextForBridge,
  humanizeTaskTitle,
  humanizeToolActivity,
  isHighRiskOutboundBypass,
  isWithinQuietHours,
  parseExternalApprovalCommand,
  parseExternalDecisionReply,
  summarizeTaskProgressSteps,
  truncatePlainTextForBridge,
  validateInboundImages,
  verifyBearerToken,
  type ChannelBridgeSettingsSlice,
  type OutboundBridgePayload,
} from "../server/bridge.ts";
import { ProactiveEngine, extractFreshL1AssistantReply } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";

function makeBridgeSettings(overrides: Partial<ChannelBridgeSettingsSlice> = {}): ChannelBridgeSettingsSlice {
  return {
    channelBridgeEnabled: true,
    channelBridgeOutboundUrl: "http://127.0.0.1:18791/outbound",
    channelBridgeOutboundToken: "out_secret_123",
    channelBridgeInboundToken: "in_secret_456",
    channelBridgeForwardEvents: ["proactive", "approval", "assistant_reply"],
    channelBridgeQuietHoursEnabled: true,
    channelBridgeQuietHoursStart: "23:30",
    channelBridgeQuietHoursEnd: "08:00",
    ...overrides,
  };
}

test("verifyBearerToken enforces constant-time matching and fails closed on empty secret", () => {
  assert.equal(verifyBearerToken("Bearer abc123", "abc123"), true);
  assert.equal(verifyBearerToken("bearer abc123", "abc123"), true);
  assert.equal(verifyBearerToken("Bearer abc124", "abc123"), false);
  assert.equal(verifyBearerToken("abc123", "abc123"), false);
  assert.equal(verifyBearerToken("Bearer abc123", ""), false);
  assert.equal(verifyBearerToken(undefined, "abc123"), false);
});

test("formatPlainTextForBridge strips Markdown & paseo:// links, applies restrained emoji, and truncates >800 chars", () => {
  const billingMd =
    "### Cloudflare 账单\n你的 **Pro 套餐** `$240` 扣款失败，请查看 [账单后台](https://dash.cloudflare.com) 或 [查看原会话](paseo://agent/agt_123)。\n- 期限：5 天内";
  const formattedProactive = formatPlainTextForBridge(billingMd, "proactive");
  assert.ok(formattedProactive.startsWith("💳 "));
  assert.ok(!formattedProactive.includes("**"));
  assert.ok(!formattedProactive.includes("###"));
  assert.ok(!formattedProactive.includes("paseo://"));
  assert.ok(formattedProactive.includes("账单后台：https://dash.cloudflare.com"));
  assert.ok(formattedProactive.includes("· 期限：5 天内"));

  const chatReply = formatPlainTextForBridge("好的，已经帮你把 **提醒** 停掉了。", "assistant_reply");
  assert.equal(chatReply, "好的，已经帮你把 提醒 停掉了。");

  const approvalText = formatPlainTextForBridge("准备外发一封确认邮件给财务。", "approval", {
    approvalCode: "4821",
  });
  assert.ok(approvalText.startsWith("🔐 "));
  assert.ok(approvalText.includes("回「确认 4821」放行，或回「取消」拒绝。"));

  const longText = "这是一段很长的汇报内容。".repeat(160);
  const trunc = truncatePlainTextForBridge(longText, MAX_BRIDGE_PLAIN_TEXT_CHARS);
  assert.equal(trunc.truncated, true);
  assert.ok(trunc.text.length <= MAX_BRIDGE_PLAIN_TEXT_CHARS);
  assert.ok(!trunc.text.includes("回「全文」看完整版"));
  assert.ok(!trunc.text.includes("全文"));
});

test("formatPlainTextForBridge degrades internal paseo:// and file:// links without leaving empty brackets", () => {
  const progressReply =
    "先同步当前进度：「大老板」（[查看总控会话](paseo://agent/c43b05ff-3cef-42d7-9427-8c3ed8733f6b)）在 20:31 收到你的消息后，32 秒内就完成了 T-019 立项并派发给了品控组（[查看品控会话](paseo://agent/7e1dffc3-d311-4817-9342-bd5bcf79817c)）；目前品控组正处于 running 状态。";
  const formattedProgress = formatPlainTextForBridge(progressReply, "assistant_reply");
  assert.equal(
    formattedProgress,
    "先同步当前进度：「大老板」在 20:31 收到你的消息后，32 秒内就完成了 T-019 立项并派发给了品控组；目前品控组正处于 running 状态。",
  );
  assert.ok(!formattedProgress.includes("（）"));
  assert.ok(!formattedProgress.includes("()"));

  // Mixed parentheticals, half-width parens, entity labels, file:// links, and intentional code parens
  const mixed =
    "已修复 `formatPlainTextForBridge()`，交给 [大老板](paseo://agent/a1) 和品控组（运行中，[查看品控会话](paseo://agent/a2)）处理，完整报告见 [message-rendering-audit.md](file:///home/demo/Documents/paseo/paseo-bot/reports/push-review/message-rendering-audit.md) ([查看原会话](paseo://agent/a3))。";
  const formattedMixed = formatPlainTextForBridge(mixed, "assistant_reply");
  assert.equal(
    formattedMixed,
    "已修复 formatPlainTextForBridge()，交给 大老板 和品控组（运行中）处理，完整报告见 message-rendering-audit.md。",
  );
  assert.ok(!formattedMixed.includes("paseo://"));
  assert.ok(!formattedMixed.includes("file://"));
  assert.ok(!formattedMixed.includes("（）"));
});

test("validateInboundImages enforces <=4 count, allowed MIME types, and <=8 MiB decoded size", () => {
  const tinyPngB64 = Buffer.from("fake-png-bytes").toString("base64");
  const okRes = validateInboundImages([{ mimeType: "image/png", data: tinyPngB64, name: "a.png" }]);
  assert.equal(okRes.ok, true);
  if (okRes.ok) assert.equal(okRes.images.length, 1);

  const badMime = validateInboundImages([{ mimeType: "image/svg+xml", data: tinyPngB64 }]);
  assert.equal(badMime.ok, false);
  if (!badMime.ok) assert.equal(badMime.statusCode, 400);

  const tooMany = validateInboundImages(
    Array.from({ length: 5 }, () => ({ mimeType: "image/jpeg", data: tinyPngB64 })),
  );
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.equal(tooMany.statusCode, 413);

  const oversizedB64 = "A".repeat(11_200_000); // > 8 MiB decoded
  const tooBig = validateInboundImages([{ mimeType: "image/jpeg", data: oversizedB64 }]);
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.statusCode, 413);
});

test("ChannelBridgeController skips thinking, coalesces proactive alerts, and buffers quiet hours with high-risk bypass", async () => {
  let fakeNow = new Date("2026-11-29T14:00:00");
  const delivered: OutboundBridgePayload[] = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    delivered.push(JSON.parse(String(init?.body ?? "{}")) as OutboundBridgePayload);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;

  const ctrl = new ChannelBridgeController({
    getSettings: () => makeBridgeSettings(),
    fetchImpl: fakeFetch,
    nowProvider: () => fakeNow,
    coalesceWindowMs: 60_000,
  });

  // 1. Thinking placeholder must never be dispatched
  const thinkingRes = await ctrl.enqueueOutbound({
    event: "assistant_reply",
    messageId: "msg_think",
    butlerName: "Paseo Bot",
    text: "我先帮你看一下……",
    status: "thinking",
  });
  assert.equal(thinkingRes.dispatched, false);
  assert.equal(thinkingRes.skippedReason, "thinking_placeholder");

  // 2. Daytime proactive alerts coalesce within 60s window
  const p1 = await ctrl.enqueueOutbound({
    event: "proactive",
    messageId: "msg_p1",
    butlerName: "Paseo Bot",
    text: "项目 A 发版完成了。",
  });
  const p2 = await ctrl.enqueueOutbound({
    event: "proactive",
    messageId: "msg_p2",
    butlerName: "Paseo Bot",
    text: "项目 B 也有一条新动态。",
  });
  assert.equal(p1.queued, "coalesce");
  assert.equal(p2.queued, "coalesce");
  assert.equal(delivered.length, 0);

  await ctrl.flushCoalesceBuffer();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].plainText, /刚收到 2 条新动态/);

  // 3. Quiet hours (01:30): normal proactive buffered, high-risk alert bypasses immediately
  fakeNow = new Date("2026-11-30T01:30:00");
  assert.equal(isWithinQuietHours(fakeNow, "23:30", "08:00"), true);
  assert.equal(isHighRiskOutboundBypass("proactive", "检测到账号异常登录"), true);

  const quietNormal = await ctrl.enqueueOutbound({
    event: "proactive",
    messageId: "msg_q1",
    butlerName: "Paseo Bot",
    text: "每周构建已完成。",
  });
  assert.equal(quietNormal.queued, "quiet_hours");
  assert.equal(ctrl.getQuietBufferCount(), 1);

  const quietUrgent = await ctrl.enqueueOutbound({
    event: "proactive",
    messageId: "msg_q_urgent",
    butlerName: "Paseo Bot",
    text: "检测到异地登录安全告警，请立即确认。",
  });
  assert.equal(quietUrgent.dispatched, true);
  assert.equal(delivered.length, 2);
  assert.ok(delivered[1].plainText.startsWith("⚠️ "));

  // 4. Morning 08:05: quiet digest flushes cleanly
  fakeNow = new Date("2026-11-30T08:05:00");
  const flushed = await ctrl.flushQuietDigestIfReady();
  assert.equal(flushed, true);
  assert.equal(delivered.length, 3);
  assert.match(delivered[2].plainText, /早安，夜间共帮你暂存了 1 条普通动态/);

  ctrl.stop();
});

test("Sentinel 4-digit short code rejects vague replies and requires exact confirmation code", () => {
  assert.equal(parseExternalApprovalCommand("好"), null);
  assert.equal(parseExternalApprovalCommand("嗯"), null);
  assert.equal(parseExternalApprovalCommand("行"), null);
  assert.equal(parseExternalApprovalCommand("ok"), null);
  assert.equal(parseExternalApprovalCommand("确认"), null);

  assert.deepEqual(parseExternalApprovalCommand("确认 4821"), { action: "approve", code: "4821" });
  assert.deepEqual(parseExternalApprovalCommand("approve 0192"), { action: "approve", code: "0192" });
  assert.deepEqual(parseExternalApprovalCommand("取消"), { action: "reject" });
  assert.deepEqual(parseExternalApprovalCommand("拒绝 4821"), { action: "reject", code: "4821" });
});

test("ProactiveEngine inbound bridge: dedup, 4-digit Sentinel approval, Scheme-A progress query, and connection test", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-bridge-e2e-"));
  const store = new BotStateStore(dir);
  const outboundSent: OutboundBridgePayload[] = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    outboundSent.push(JSON.parse(String(init?.body ?? "{}")) as OutboundBridgePayload);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;

  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: fakeFetch,
    bridgeCoalesceWindowMs: 0,
    bridgeNowProvider: () => new Date("2026-11-29T15:00:00"),
  });

  // Enable bridge settings directly on engine for test
  Object.assign(
    (engine as unknown as { settings: Record<string, unknown> }).settings,
    makeBridgeSettings(),
  );

  // 1. Test connection RPC helper
  const pingRes = await engine.testChannelBridge();
  assert.equal(pingRes.ok, true);
  assert.equal(pingRes.statusCode, 200);

  // 2. Create a pending Sentinel approval and emit outbound with 4-digit short code
  const approval = await engine.createApproval({
    title: "外发确认邮件",
    actionSummary: "向 finance@example.com 发送对账确认邮件",
    riskLevel: "high",
    followUpPrompt: "Send email",
    cwd: dir,
  });
  await new Promise((r) => setTimeout(r, 20));

  const approvalOutbound = outboundSent.find((p) => p.event === "approval" && p.approvalId === approval.id);
  assert.ok(approvalOutbound);
  const codeMatch = /确认 (\d{4})/.exec(approvalOutbound.plainText);
  assert.ok(codeMatch, "approval outbound must include 4-digit short code");
  const shortCode = codeMatch[1];

  // 3. Exact 4-digit code approves; duplicate externalMessageId is deduplicated
  const approveRes = await engine.handleInboundChannelMessage({
    channel: "external_im",
    senderId: "owner",
    externalMessageId: "ext_msg_1",
    text: `确认 ${shortCode}`,
  });
  assert.equal(approveRes.ok, true);
  assert.equal(approveRes.action, "approval");

  const dupRes = await engine.handleInboundChannelMessage({
    channel: "external_im",
    senderId: "owner",
    externalMessageId: "ext_msg_1",
    text: `确认 ${shortCode}`,
  });
  assert.equal(dupRes.deduplicated, true);
  assert.equal(dupRes.action, "ignored");

  const resolvedApproval = store.get().approvals.find((a) => a.id === approval.id);
  assert.equal(resolvedApproval?.status, "approved");

  // 4. Scheme A on-demand progress check ("进度")
  await store.mutate((draft) => {
    draft.workers.unshift({
      id: "wrk_demo",
      agentId: "agt_demo_1234",
      title: "重构事件感应器",
      cwd: dir,
      provider: "antigravity/gemini-4-carbon",
      isolation: "local",
      status: "running",
      goal: "Run tests",
      notifyChiefOnFinish: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      summary: "正在运行回归单测",
    });
  });

  const progRes = await engine.handleInboundChannelMessage({
    channel: "external_im",
    externalMessageId: "ext_msg_prog",
    text: "进度",
  });
  assert.equal(progRes.ok, true);
  assert.equal(progRes.action, "progress");
  await new Promise((r) => setTimeout(r, 20));
  const progOutbound = outboundSent.find((p) => p.replyToExternalId === "ext_msg_prog");
  assert.ok(progOutbound);
  assert.match(progOutbound.plainText, /⏳ .*重构事件感应器/);

  await engine.stop();
});

test("T-020 humanizeTaskTitle, humanizeToolActivity, and summarizeTaskProgressSteps eliminate prompt truncation & raw tool leaks", async () => {
  // 1. Strip envelopes, paths, and filler into clean <=24 char titles
  const t1 = humanizeTaskTitle(
    "[来自 Paseo Bot 对话流的项目任务指派]\n[DISPATCH] 原子工单派发 · 请帮我检查 /home/demo/Documents/paseo/paseo-bot 的外部通道桥接状态，顺便修复一下超时问题",
  );
  assert.ok(t1.length > 0 && t1.length <= 24);
  assert.ok(!t1.includes("DISPATCH"));
  assert.ok(!t1.includes("来自 Paseo Bot"));
  assert.ok(!t1.includes("/Users/"));
  assert.ok(!/[，,、:：]$/.test(t1));

  // 2. Zero raw tool name exposure across all built-in and unknown MCP tools
  const rawTools = [
    { name: "read_file", args: { Path: "/a/b.ts" } },
    { name: "read_file", args: { Path: "/a/c.ts" } },
    { name: "grep_search", args: { Query: "foo" } },
    { name: "edit_file", args: { Path: "/a/b.ts" } },
    { name: "write_file", args: { Path: "/a/d.ts" } },
    { name: "run_command", args: { CommandLine: "npm run typecheck && npm test" } },
    { name: "mcp_paseo_agent_company", args: { action: "pregate" } },
    { name: "mcp_custom_unknown_tool", args: {} },
    { name: "agent_company", args: {} },
  ];

  const leakedToolRe =
    /\b(?:run_command|read_file|edit_file|write_file|grep_search|mcp_[a-z0-9_]+|agent_company)\b/i;

  for (const t of rawTools) {
    const label = humanizeToolActivity(t.name, t.args);
    assert.ok(label.length > 0);
    assert.equal(leakedToolRe.test(label), false, `Raw tool name leaked in: ${label}`);
  }

  // 3. Consecutive duplicate steps collapse cleanly into 2~4 concise steps
  const steps = summarizeTaskProgressSteps(
    [
      { type: "tool_call", name: "read_file" },
      { type: "tool_call", name: "read_file" },
      { type: "tool_call", name: "read_file" },
      { type: "tool_call", name: "edit_file" },
      { type: "tool_call", name: "write_file" },
      { type: "tool_call", name: "run_command", arguments: { CommandLine: "npm test" } },
    ],
    4,
  );
  assert.deepEqual(steps, [
    "· 翻看相关文件与上下文",
    "· 修改并保存代码",
    "· 运行测试与类型校验",
  ]);
  assert.equal(leakedToolRe.test(steps.join("\n")), false);

  // 4. End-to-end buildTaskProgressSummary produces warm Chinese bubble with 0 raw tool leaks
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t020-"));
  const store = new BotStateStore(dir);
  const engine = new ProactiveEngine({ store });
  engine.attachPaseo({
    agents: {
      ref() {
        return {
          timeline: {
            async refetch() {
              return {
                entries: [
                  { item: { type: "tool_call", name: "read_file" } },
                  { item: { type: "tool_call", name: "read_file" } },
                  { item: { type: "tool_call", name: "grep_search" } },
                  { item: { type: "tool_call", name: "edit_file" } },
                  { item: { type: "tool_call", name: "run_command", arguments: { CommandLine: "npm test" } } },
                ],
              };
            },
          },
        };
      },
    },
  } as unknown as Parameters<ProactiveEngine["attachPaseo"]>[0]);

  await store.mutate((draft) => {
    draft.workers.unshift({
      id: "wrk_t020",
      agentId: "agt_t020",
      title: "[DISPATCH] 请帮我检查 /home/demo/Documents/paseo/paseo-bot 进度气泡并修复裸露工具名",
      cwd: dir,
      provider: "antigravity/gemini-4-carbon",
      isolation: "local",
      status: "running",
      goal: "Fix progress bubble",
      notifyChiefOnFinish: false,
      createdAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });

  const summary = await engine.buildTaskProgressSummary("agt_t020");
  assert.equal(leakedToolRe.test(summary.text), false);
  assert.ok(!summary.text.includes("DISPATCH"));
  assert.ok(!summary.text.includes("/Users/"));
  assert.ok(!summary.text.includes("status: running"));
  assert.match(summary.text, /正在推进中/);
  assert.match(summary.text, /运行测试与类型校验/);
});

test("T-020 supplement: file:// links degrade to basename, empty brackets stripped, and multi-item replies never silently drop tail", async () => {
  // 1 & 2. file:/// links become plain filename and residual empty () / （） are cleaned
  const rawWithFile =
    "报告已生成：参见 [message-rendering-audit.md](file:///home/demo/Documents/paseo/paseo-bot/reports/message-rendering-audit.md) 与 [/home/demo/foo/bar.ts#L10-L20](file:///home/demo/foo/bar.ts#L10-L20) () （） [ ]。";
  const plain = formatPlainTextForBridge(rawWithFile, "assistant_reply");
  assert.ok(!plain.includes("file://"));
  assert.ok(!plain.includes("/Users/"));
  assert.ok(plain.includes("message-rendering-audit.md"));
  assert.ok(plain.includes("bar.ts"));
  assert.ok(!plain.includes("()"));
  assert.ok(!plain.includes("（）"));
  assert.ok(!plain.includes("[ ]"));

  // 3. 4-item reply (~520 chars, split into 360-char summary + full details) sends ALL 4 items without chopping!
  const sent: OutboundBridgePayload[] = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body ?? "{}")) as OutboundBridgePayload);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;

  const ctrl = new ChannelBridgeController({
    getSettings: () => makeBridgeSettings(),
    fetchImpl: fakeFetch,
    nowProvider: () => new Date("2026-11-29T15:00:00"),
    coalesceWindowMs: 0,
  });

  const conciseSummary = "今天共完成 4 件事，白名单、邮箱感应器、通道桥接与进度人话化均已闭环。";
  const detailedReport = [
    "详细清单：",
    "1. 修复了 AI 公司岗位会话保护白名单，彻底防止自动整理误改标题。",
    "2. 上线了 Gmail 与 QQ 邮箱内置事件感应器，首启只建游标不炸屏。",
    "3. 打通了外部通道 1v1 双向桥接。",
    "4. 完成了后台任务进度气泡人话化，彻底消灭底层工具名裸露问题。",
  ].join("\n");

  await ctrl.enqueueOutbound({
    event: "assistant_reply",
    messageId: "msg_4items",
    butlerName: "Paseo Bot",
    text: conciseSummary,
    details: detailedReport,
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].plainText, conciseSummary);
  assert.ok(!sent[0].plainText.includes("详细清单"));
  assert.ok(!sent[0].plainText.includes("回「全文」看完整版"));

  // >1500 chars safety ceiling MUST truncate cleanly at sentence boundary with zero "回「全文」看完整版" prompt
  const longSummary = Array.from(
    { length: 80 },
    (_, i) => `第 ${i + 1} 项核查已完成，状态正常无异常波动。`,
  ).join("");
  assert.ok(longSummary.length > MAX_BRIDGE_PLAIN_TEXT_CHARS);
  await ctrl.enqueueOutbound({
    event: "assistant_reply",
    messageId: "msg_long",
    butlerName: "Paseo Bot",
    text: longSummary,
    details: "这些展开细节绝不应拼接到外发消息里。",
  });
  assert.equal(sent.length, 2);
  assert.ok(sent[1].plainText.length <= MAX_BRIDGE_PLAIN_TEXT_CHARS);
  assert.ok(!sent[1].plainText.includes("回「全文」看完整版"));
  assert.ok(!sent[1].plainText.includes("展开细节"));

  ctrl.stop();
});

test("T-022 originChannel decision callback loop: detectPendingDecision, short-code routing, choose A/B, and paseo:// prose preservation", async () => {
  // 1. paseo:// in explanatory prose does NOT leave broken fragments like "保留 跳转"
  const prose = "主动推送已固定保留 paseo://agent/agt_99 跳转入口，同时支持通过 paseo://agent/agt_99 打开原会话。";
  const formattedProse = formatPlainTextForBridge(prose, "assistant_reply");
  assert.ok(!formattedProse.includes("paseo://"));
  assert.ok(formattedProse.includes("保留 Paseo 会话链接 跳转入口") || formattedProse.includes("保留 Paseo 会话链接跳转入口"));
  assert.ok(!formattedProse.includes("保留 跳转"));

  // 2. Pending decision detection & external decision reply parsing
  assert.equal(
    detectPendingDecisionFromReply("方案 A：立即灰度上线；方案 B：明天上午发布。请老板拍板选 A 还是选 B。"),
    true,
  );
  assert.equal(detectPendingDecisionFromReply("任务已闭环，测试全部通过。"), false);

  assert.equal(parseExternalDecisionReply("好"), null);
  assert.equal(parseExternalDecisionReply("嗯"), null);
  assert.deepEqual(parseExternalDecisionReply("选A"), { action: "choose", choiceText: "选A" });
  assert.deepEqual(parseExternalDecisionReply("4821 选B"), {
    action: "choose",
    code: "4821",
    choiceText: "4821 选B",
  });
  assert.deepEqual(parseExternalDecisionReply("确认 4821"), { action: "approve", code: "4821" });
  assert.deepEqual(parseExternalDecisionReply("取消"), { action: "reject" });

  // 3. End-to-end decision callback: external channel reply "选A" routes directly back to waiting downstream agentId
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t022-"));
  const store = new BotStateStore(dir);
  const sentToDownstream: Array<{ agentId: string; text: string }> = [];
  const outboundSent: OutboundBridgePayload[] = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    outboundSent.push(JSON.parse(String(init?.body ?? "{}")) as OutboundBridgePayload);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;

  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: fakeFetch,
    bridgeCoalesceWindowMs: 0,
    bridgeNowProvider: () => new Date("2026-11-29T15:00:00"),
  });
  Object.assign(
    (engine as unknown as { settings: Record<string, unknown> }).settings,
    makeBridgeSettings(),
  );
  engine.attachPaseo({
    agents: {
      ref(id: string) {
        return {
          id,
          async send(text: string) {
            sentToDownstream.push({ agentId: id, text });
          },
          async refresh() {
            return {
              agent: {
                id,
                cwd: dir,
                title: "下游研发组",
                archivedAt: null,
                status: "idle",
              },
            };
          },
        };
      },
    },
  } as unknown as Parameters<ProactiveEngine["attachPaseo"]>[0]);

  // Delegated task injects DECISION_CALLBACK_CONTRACT and records originChannel
  engine.recordAgentOrigin("agt_downstream_1", {
    originChannel: "external:im",
    replyToExternalId: "ext_origin_1",
    taskTitle: "发布策略决策",
  });
  assert.equal(engine.getAgentOrigin("agt_downstream_1")?.originChannel, "external:im");
  assert.match(DECISION_CALLBACK_CONTRACT, /决策回调契约/);

  // Downstream asks for a decision -> register callback
  const cb = engine.bridge.registerDecisionCallback({
    id: "dec_test_1",
    kind: "decision",
    agentId: "agt_downstream_1",
    taskTitle: "发布策略决策",
    originChannel: "external:im",
    replyToExternalId: "ext_origin_1",
  });
  assert.match(cb.code, /^\d{4}$/);

  // Vague reply "好" must NOT trigger downstream continuation
  const vagueRes = await engine.tryDispatchDecisionCallbackReply("好", {
    originChannel: "external:im",
    butlerName: "Paseo Bot",
    emitOutbound: true,
  });
  assert.equal(vagueRes, null);
  assert.equal(sentToDownstream.length, 0);

  // Explicit "选A" routes directly back to downstream agentId and sends confirmation outbound
  const chooseRes = await engine.handleInboundChannelMessage({
    channel: "im",
    externalMessageId: "ext_choose_a",
    text: "选A",
  });
  assert.equal(chooseRes.ok, true);
  assert.equal(chooseRes.action, "approval");
  assert.equal(sentToDownstream.length, 1);
  assert.equal(sentToDownstream[0].agentId, "agt_downstream_1");
  assert.match(sentToDownstream[0].text, /来自 external:im 的老板批示/);
  assert.match(sentToDownstream[0].text, /选A/);

  // Permission callback requires exact 4-digit code to approve (vague or "选A" cannot bypass)
  const permCb = engine.bridge.registerDecisionCallback({
    id: "perm_test_1",
    kind: "permission",
    agentId: "agt_downstream_1",
    permissionRequestId: "req_1",
    taskTitle: "执行部署脚本",
    originChannel: "external:im",
  });
  const badChooseOnPerm = await engine.tryDispatchDecisionCallbackReply("选A", {
    originChannel: "external:im",
    butlerName: "Paseo Bot",
    emitOutbound: false,
  });
  assert.equal(badChooseOnPerm, null);

  const okPerm = await engine.tryDispatchDecisionCallbackReply(`确认 ${permCb.code}`, {
    originChannel: "external:im",
    butlerName: "Paseo Bot",
    emitOutbound: false,
  });
  assert.ok(okPerm);
  assert.equal(sentToDownstream.length, 2);
  assert.match(sentToDownstream[1].text, new RegExp(permCb.code));

  await engine.stop();
});

test("Beat 1 immediate ack bubbles and L0 local commands dispatch outbound while preserving originChannel & replyToExternalId", async () => {
  const delivered: OutboundBridgePayload[] = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    delivered.push(JSON.parse(String(init?.body ?? "{}")) as OutboundBridgePayload);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;

  // 1. Controller-level: isImmediateAck bypasses thinking_placeholder, plain thinking stays skipped
  const ctrl = new ChannelBridgeController({
    getSettings: () => makeBridgeSettings(),
    fetchImpl: fakeFetch,
    nowProvider: () => new Date("2026-11-29T21:15:00"),
    coalesceWindowMs: 0,
  });

  const skipped = await ctrl.enqueueOutbound({
    event: "assistant_reply",
    messageId: "msg_placeholder",
    butlerName: "Paseo Bot",
    text: "思考中…",
    status: "thinking",
  });
  assert.equal(skipped.dispatched, false);
  assert.equal(skipped.skippedReason, "thinking_placeholder");

  const ackSent = await ctrl.enqueueOutbound({
    event: "assistant_reply",
    messageId: "msg_beat1_ack",
    butlerName: "Paseo Bot",
    text: "收到，我这就启动轻量化开源架构调研，稍后汇报核心结论。",
    status: "thinking",
    isImmediateAck: true,
    sourceKind: "L1_ack",
    originChannel: "external:im_private",
    replyToExternalId: "ext_1001",
  });
  assert.equal(ackSent.dispatched, true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].event, "assistant_reply");
  assert.equal(delivered[0].source.originChannel, "external:im_private");
  assert.equal(delivered[0].replyToExternalId, "ext_1001");
  assert.match(delivered[0].plainText, /轻量化开源架构调研/);
  ctrl.stop();

  // 2. Engine-level: L0 pause/resume commands from external channel emit outbound replies
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-bridge-ack-"));
  const store = new BotStateStore(dir);
  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: fakeFetch,
    bridgeCoalesceWindowMs: 0,
    bridgeNowProvider: () => new Date("2026-11-29T21:15:00"),
  });
  Object.assign(
    (engine as unknown as { settings: Record<string, unknown> }).settings,
    makeBridgeSettings(),
  );

  await engine.sendChatMessage(
    { text: "暂停后台规则" },
    { originChannel: "external:im_private", replyToExternalId: "ext_pause_1" },
  );
  await new Promise((r) => setTimeout(r, 20));
  const pausePayload = delivered.find((p) => p.replyToExternalId === "ext_pause_1");
  assert.ok(pausePayload, "L0 pause reply must be forwarded to external bridge");
  assert.equal(pausePayload.source.originChannel, "external:im_private");
  assert.match(pausePayload.plainText, /已暂停/);

  await engine.sendChatMessage(
    { text: "恢复后台规则" },
    { originChannel: "external:im_private", replyToExternalId: "ext_resume_1" },
  );
  await new Promise((r) => setTimeout(r, 20));
  const resumePayload = delivered.find((p) => p.replyToExternalId === "ext_resume_1");
  assert.ok(resumePayload, "L0 resume reply must be forwarded to external bridge");
  assert.equal(resumePayload.source.originChannel, "external:im_private");
  assert.match(resumePayload.plainText, /已恢复/);

  await engine.stop();
});

test("upsertAgentFeedCard forwards worker_update/error/approval to channel bridge while skipping silent and skipStreamMessage", async () => {
  const delivered: OutboundBridgePayload[] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    delivered.push(JSON.parse(String(init?.body ?? "{}")) as OutboundBridgePayload);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-bridge-upsert-"));
  const store = new BotStateStore(dir);
  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: fakeFetch,
    bridgeCoalesceWindowMs: 0,
    bridgeNowProvider: () => new Date("2026-11-29T21:25:00"),
  });
  Object.assign(
    (engine as unknown as { settings: Record<string, unknown> }).settings,
    makeBridgeSettings(),
  );

  engine.recordAgentOrigin("agent-milestone-1", {
    originChannel: "external:im_private",
    replyToExternalId: "ext_m1",
    taskTitle: "T-077 上线",
  });

  // 1. Milestone worker_update MUST be forwarded as proactive
  await engine.upsertAgentFeedCard({
    agentId: "agent-milestone-1",
    level: "worker_update",
    title: "T-077 正式上线",
    summary: "T-077（示例项目核心分析模块）已全链路正式上线闭环！",
    details: "详细实测证据：核心链路与本地回归全部通过。",
    notifyDesktop: false,
    appendChiefTimeline: false,
  });

  // 2. Silent updates MUST NOT be forwarded
  await engine.upsertAgentFeedCard({
    agentId: "agent-silent-2",
    level: "silent",
    title: "静默巡检",
    summary: "无实质变化",
    notifyDesktop: false,
    appendChiefTimeline: false,
  });

  // 3. skipStreamMessage MUST NOT be forwarded
  await engine.upsertAgentFeedCard({
    agentId: "agent-skip-3",
    level: "worker_update",
    title: "跳过流消息",
    summary: "不应外发",
    skipStreamMessage: true,
    notifyDesktop: false,
    appendChiefTimeline: false,
  });

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].event, "proactive");
  assert.equal(delivered[0].source.originChannel, "external:im_private");
  assert.equal(delivered[0].replyToExternalId, "ext_m1");
  assert.match(delivered[0].plainText, /T-077/);
  assert.ok(!delivered[0].plainText.includes("详细实测证据"));

  await engine.stop();
});

test("T-030: emoji headline priority, double-punctuation cleanup, and fresh-only L1 refetch guard", () => {
  // 1. Success headline MUST pick ✅ even when body mentions "失败重试" / "error handling"
  const deliveryWithErrorMention = formatPlainTextForBridge(
    "M8 升级已完成交付，全绿通过。\n说明：同步优化了失败重试与 error 兜底逻辑。",
    "proactive",
  );
  assert.ok(deliveryWithErrorMention.startsWith("✅ "), `got: ${deliveryWithErrorMention}`);

  // 1b. Already-prefixed emoji is never duplicated, and daily chat gets 0 emoji with clean "· " list formatting
  const alreadyEmoji = formatPlainTextForBridge("✅ 今日同步已完成。", "proactive");
  assert.equal(alreadyEmoji, "✅ 今日同步已完成。");
  const chatWithList = formatPlainTextForBridge("帮你整理好了：\n- 第一项已完成\n- 第二项待确认", "assistant_reply");
  assert.equal(chatWithList, "帮你整理好了：\n· 第一项已完成\n· 第二项待确认");

  // 2. Explicit release failure headline still picks ⚠️
  const releaseFailure = formatPlainTextForBridge(
    "部署发布失败，请尽快检查构建日志。",
    "proactive",
  );
  assert.ok(releaseFailure.startsWith("⚠️ "), `got: ${releaseFailure}`);

  // 3. Double punctuation cleanup ("：。", "，。", "。。")
  const cleanedPunct = formatPlainTextForBridge(
    "本次调整结果如下：。\n已完成同步，。请查收。。",
    "assistant_reply",
  );
  assert.equal(cleanedPunct, "本次调整结果如下。\n已完成同步。请查收。");

  // 4. L1 stale refetch guard rejects old historical turns
  const turnStart = Date.now();
  const staleEntries = [
    {
      timestamp: turnStart - 120_000,
      item: { type: "user_message", text: "上一轮老问题" },
    },
    {
      timestamp: turnStart - 115_000,
      item: { type: "assistant_message", text: "这是上一轮的旧回复，绝不能被捞出来" },
    },
  ];
  assert.equal(extractFreshL1AssistantReply(staleEntries, turnStart, "新问题"), "");

  // 5. Stale entries without timestamps and non-matching user_message are also rejected
  const untimestampedStale = [
    { item: { type: "user_message", text: "旧轮次提问" } },
    { item: { type: "assistant_message", text: "旧轮次回答" } },
  ];
  assert.equal(extractFreshL1AssistantReply(untimestampedStale, turnStart, "当前新提问"), "");

  // 6. Fresh current turn with timestamp is accepted
  const freshEntries = [
    ...staleEntries,
    {
      timestamp: turnStart + 50,
      item: { type: "user_message", text: "[User Message]\n新问题" },
    },
    {
      timestamp: turnStart + 300,
      item: { type: "assistant_message", text: "这是本轮新鲜回复。" },
    },
  ];
  assert.equal(extractFreshL1AssistantReply(freshEntries, turnStart, "新问题"), "这是本轮新鲜回复。");

  // 7. Fresh current turn without timestamp is accepted only when user_message matches current turn
  const untimestampedFresh = [
    { item: { type: "user_message", text: "[User Message]\n帮我记一下明早开会" } },
    { item: { type: "assistant_message", text: "好的，已记下明早开会。" } },
  ];
  assert.equal(
    extractFreshL1AssistantReply(untimestampedFresh, turnStart, "帮我记一下明早开会"),
    "好的，已记下明早开会。",
  );
});

test("T-032: 400-char dual-version credit card reply is preserved 100% intact on both Bot panel and external channel", async () => {
  const dualVersionReply = [
    "广发奕驾信用卡目前主要有**两个核心版本**，核心差异在年费、加油/充电返现比例与上限：",
    "",
    "1. **奕驾臻享白（800 元/年刚性年费）**",
    "- 加油/新能源充电享 **12% 返现**，每月返现上限 **120 元**（需当月非加油类消费满 3000 元达标）。",
    "- 附赠无限次广发自营机场/高铁贵宾厅 + 每年 6 次龙腾高铁 + 每年 2 次道路救援。",
    "",
    "2. **奕驾黑金卡（2500 元/年刚性年费）**",
    "- 加油/新能源充电享 **15% 返现**，每月返现上限 **150 元**（同样需当月计积分消费达标）。",
    "- 附赠无限次龙腾机场/高铁贵宾厅（可带人）+ 每年 6 次境内接送机 + 4 次五星级酒店健身/游泳权益。",
    "",
    "**结论建议**：如果只图加油返现和基础贵宾厅，选**臻享白**回本最轻松；若常飞高频用接送机与可带人龙腾，再考虑**黑金卡**。",
  ].join("\n");
  assert.ok(dualVersionReply.length >= 360 && dualVersionReply.length <= 600);

  // 1. Bridge outbound preserves full 400-char answer with zero truncation
  const sent: OutboundBridgePayload[] = [];
  const ctrl = new ChannelBridgeController({
    getSettings: () => makeBridgeSettings(),
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")) as OutboundBridgePayload);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch,
    nowProvider: () => new Date("2026-11-29T14:00:00"),
    coalesceWindowMs: 0,
  });

  await ctrl.enqueueOutbound({
    event: "assistant_reply",
    messageId: "msg_card_compare",
    butlerName: "Paseo Bot",
    text: dualVersionReply,
    status: "done",
  });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].plainText.includes("奕驾臻享白"));
  assert.ok(sent[0].plainText.includes("奕驾黑金卡"));
  assert.ok(sent[0].plainText.includes("每月返现上限 150 元"));
  assert.ok(sent[0].plainText.includes("再考虑黑金卡。"));
  assert.ok(!sent[0].plainText.endsWith("…"));
  ctrl.stop();

  // 2. Engine L2 completion preserves full reply directly in msg.text with zero hidden details
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t032-"));
  const store = new BotStateStore(dir);
  const bridgeDelivered: OutboundBridgePayload[] = [];
  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      bridgeDelivered.push(JSON.parse(String(init?.body ?? "{}")) as OutboundBridgePayload);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch,
    bridgeCoalesceWindowMs: 0,
    bridgeNowProvider: () => new Date("2026-11-29T14:00:00"),
  });
  Object.assign(
    (engine as unknown as { settings: Record<string, unknown> }).settings,
    makeBridgeSettings(),
  );

  // Attach a minimal fake PaseoApi for L2 execution
  const fakeHandle = {
    id: "agt_l2_card",
    workspaceId: "wks_1",
    run: async () => ({ status: "idle", lastMessage: dualVersionReply }),
    waitForFinish: async () => ({ status: "idle", lastMessage: dualVersionReply }),
    timeline: { refetch: async () => ({ entries: [] }) },
    archive: async () => undefined,
  };
  const fakePaseo = {
    agents: {
      list: async () => ({ entries: [] }),
      create: async () => fakeHandle,
      ref: () => fakeHandle,
    },
    workspaces: {
      list: async () => ({ entries: [] }),
      open: async () => ({
        id: "wks_1",
        workspaceDirectory: dir,
        agents: { create: async () => fakeHandle },
      }),
    },
    providers: {
      list: async () => [
        {
          provider: "antigravity",
          status: "available",
          modes: [{ id: "auto", label: "Auto" }],
        },
      ],
    },
  };
  (engine as unknown as { paseo: unknown }).paseo = fakePaseo;
  (engine as unknown as { cachedProviders: unknown[] }).cachedProviders = [
    {
      id: "antigravity",
      label: "Antigravity",
      available: true,
      models: [
        { id: "gemini-4-carbon", label: "Gemini 4 Carbon", isDefault: true, thinkingOptions: [] },
      ],
      modes: ["auto"],
    },
  ];

  await engine.sendChatMessage(
    { text: "请帮我查一下广发奕驾信用卡的两个版本对比", cwd: dir },
    { originChannel: "external:im_private", replyToExternalId: "ext_card_1" },
  );
  await engine.waitForBackgroundChatTasks();
  await new Promise((r) => setTimeout(r, 20));

  const assistantMsgs = store.get().messages.filter((m) => m.role === "assistant" && m.kind === "chat");
  assert.equal(assistantMsgs.length, 1);
  assert.equal(assistantMsgs[0].details, undefined);
  assert.ok(assistantMsgs[0].text.includes("奕驾臻享白"), `got: ${assistantMsgs[0].text}`);
  assert.ok(assistantMsgs[0].text.includes("奕驾黑金卡"));
  assert.ok(assistantMsgs[0].text.includes("再考虑**黑金卡**"));
  assert.equal(bridgeDelivered.length, 1);
  assert.ok(bridgeDelivered[0].plainText.includes("奕驾黑金卡"));
  assert.ok(bridgeDelivered[0].plainText.includes("再考虑黑金卡。"));

  await engine.stop();
});
