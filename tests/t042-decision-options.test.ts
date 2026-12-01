import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  ChannelBridgeController,
  buildPendingDecisionSummary,
  detectPendingDecisionFromReply,
  extractDecisionOptions,
  parseExternalDecisionReply,
  truncatePlainTextForBridge,
} from "../server/bridge.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-042: detectPendingDecisionFromReply rejects declarative governance reports (1139 false-positive class)", () => {
  const falsePositiveSamples = [
    // 1139-style governance report mentioning 拍板 & A/B 选项
    "已记入集团 ADR-017 规范铁律：后续凡涉及需要老板拍板的方案 A / 方案 B 选项，必须完整保留选项说明与推荐项，严禁截断。本条仅作同步，无需回复。",
    // Recorded rule with quoted tokens
    "[HANDOFF] 已入账：在 PLAYBOOK 中补充了「请老板拍板」「方案 A vs B」及 `[ESCALATE]` 模板规范，当前已落盘并生效，无需确认。",
    // Declarative comparison already concluded
    "方案对比已归档：方案 A 成本更低、方案 B 吞吐更高，团队已按既定铁律采用方案 A 完成上线闭环。",
    // Meta-rule describing conditional trigger
    "规则说明：当下游回复包含「需要你拍板」或「选 A / 选 B」字样时，系统会走审批回调链路；若无异常则静默。",
    // Completed summary with no action needed
    "本周巡检简报 [HEARTBEAT]：已完成治理台账同步，历史拍板项均已入账，当前无待办，无需回复。",
    // Pure completion report
    "已闭环并完成全部测试，无需确认。",
  ];

  for (const sample of falsePositiveSamples) {
    assert.equal(
      detectPendingDecisionFromReply(sample),
      false,
      `Expected false for declarative report: ${sample}`,
    );
  }
});

test("T-042: detectPendingDecisionFromReply preserves true decision escalations including options mentioning 无需确认", () => {
  const truePositiveSamples = [
    // AlphaCommerce 3255/1574 style [ESCALATE] with long background + Option A/B
    [
      "[ESCALATE] 升级请求董事会（老板）拍板 · ADR-008",
      "- 触发原因：涉及实盘策略仓位上限调整",
      "- 关键背景：近 30 天回测显示当前单票上限过于保守，错失约 18% 收益，但提高上限会小幅抬升回撤波动。",
      "- 方案 A（推荐）：单票上限从 10% 提至 15%，配合 3% 移动止损，收益提升且回撤可控。",
      "- 方案 B（备选）：维持 10% 上限不变，仅扩大候选池范围，零额外回撤风险。",
      "- 决策落盘路径：已预登记至 .company/decisions.md，请老板批示选 A 或 B。",
    ].join("\n"),
    // Option body itself mentions "无需确认", yet overall message asks owner to decide
    [
      "关于账单提醒策略整理了两个方案：",
      "- 方案 A（推荐）：小额账单自动归档、无需确认；大额账单推送微信。",
      "- 方案 B：所有账单都推送微信人工确认。",
      "请老板拍板选 A 或 B。",
    ].join("\n"),
    // Concise direct decision questions
    "两种迁移策略已整理好，方案 A vs B 你看选哪个？",
    "本次发布涉及数据库结构变更，请拍板是否同意执行。",
    "如果测试没问题，请老板拍板是否今天就灰度上线。",
  ];

  for (const sample of truePositiveSamples) {
    assert.equal(
      detectPendingDecisionFromReply(sample),
      true,
      `Expected true for genuine decision request: ${sample}`,
    );
  }
});

test("T-042: extractDecisionOptions & buildPendingDecisionSummary always preserve all options and 4-digit code", () => {
  // 1. AlphaCommerce 3255 style long background + multi-line options
  const escalateReply = [
    "[ESCALATE] 升级请求董事会（老板）拍板 · ADR-008",
    "- 触发原因：实盘风控参数变更需要老板定夺，涉及单票仓位与回撤阈值。",
    "- 关键背景：过去两周连续多笔标的触发 10% 上限导致踏空主升浪，团队完成 90 天历史回测并做完压力测试，详细对比与风控边界已写入报告，现提供两套可执行方案供选择。",
    "- **方案 A（推荐）**：单票上限提至 15% + 开启 3% 移动止损，年化提升约 6.4%，最大回撤增幅 < 0.8%。",
    "- **方案 B（备选）**：保持 10% 上限不变，仅扩充观察池标的数，策略零改动但收益弹性较低。",
    "- 决策落盘路径：已预登记至 .company/decisions.md，请老板批示选 A 或 B。",
  ].join("\n");

  const extracted = extractDecisionOptions(escalateReply);
  assert.equal(extracted.options.length, 2);
  assert.ok(extracted.options[0].includes("方案 A（推荐）"));
  assert.ok(extracted.options[1].includes("方案 B（备选）"));

  const summary = buildPendingDecisionSummary(escalateReply, "3255", {
    fallbackTitle: "仓位上限调整",
  });
  assert.ok(summary.includes("方案 A（推荐）"), `Missing Option A in summary: ${summary}`);
  assert.ok(summary.includes("方案 B（备选）"), `Missing Option B in summary: ${summary}`);
  // Multi-option footer: unambiguous choice cue with trailing short-code example, NEVER mixing "确认 3255"
  assert.ok(
    summary.includes("直接回「选A」或「选B」（多条待办时可附短码，如「选A 3255」），回「取消」中止。"),
    `Expected multi-option footer: ${summary}`,
  );
  assert.equal(summary.includes("确认 3255"), false, "Multi-option footer must not mix '确认 <code'>");

  // Single yes/no approval scenario (no A/B branch) -> unambiguous confirmation footer
  const singleApprovalReply = "本次发布涉及生产数据库结构变更，请老板拍板是否同意立即执行。";
  const singleSummary = buildPendingDecisionSummary(singleApprovalReply, "3255", {
    fallbackTitle: "数据库变更审批",
  });
  assert.ok(
    singleSummary.includes("回「确认 3255」批准执行，回「取消」中止。"),
    `Expected single-approval footer: ${singleSummary}`,
  );
  assert.equal(singleSummary.includes("选A"), false, "Single-approval footer must not mention 选A");

  // Parse trailing short code ("选A 3255", "选方案B 1574") as well as leading ("3255 选A")
  assert.deepEqual(parseExternalDecisionReply("选A 3255"), {
    action: "choose",
    code: "3255",
    choiceText: "选A 3255",
  });
  assert.deepEqual(parseExternalDecisionReply("选方案B 1574"), {
    action: "choose",
    code: "1574",
    choiceText: "选方案B 1574",
  });
  assert.deepEqual(parseExternalDecisionReply("3255 选A"), {
    action: "choose",
    code: "3255",
    choiceText: "3255 选A",
  });
  assert.equal(parseExternalDecisionReply("3255 选A 1574"), null);

  // 2. Heading-style options (option title on one line, details on next line)
  const headingOptionsReply = [
    "关于定时同步频率，整理了两个方向：",
    "### 方案 A（推荐）",
    "每 15 分钟增量拉取，兼顾时效与配额消耗。",
    "### 方案 B",
    "每小时全量拉取，实现最简单但延迟偏高。",
    "请老板批示选 A 或 B。",
  ].join("\n");
  const headingExtracted = extractDecisionOptions(headingOptionsReply);
  assert.equal(headingExtracted.options.length, 2);
  assert.ok(headingExtracted.options[0].includes("每 15 分钟增量拉取"));
  assert.ok(headingExtracted.options[1].includes("每小时全量拉取"));

  // 3. Inline single-line options
  const inlineExtracted = extractDecisionOptions(
    "方案 A：立即灰度上线；方案 B：明天上午发布。请老板拍板选 A 还是选 B。",
  );
  assert.equal(inlineExtracted.options.length, 2);
  assert.ok(inlineExtracted.options[0].includes("立即灰度上线"));
  assert.ok(inlineExtracted.options[1].includes("明天上午发布"));
});

test("T-042: bridge truncation never clips 4-digit footer and approval outbound attaches options from details", async () => {
  // 1. Truncation preserves trailing 4-digit confirmation/choice footer
  const longMultiBody = `${"这是一段非常详细的背景分析与风险评估说明。".repeat(80)}\n\n直接回「选A」或「选B」（多条待办时可附短码，如「选A 3255」），回「取消」中止。`;
  const truncatedMulti = truncatePlainTextForBridge(longMultiBody, 300);
  assert.equal(truncatedMulti.truncated, true);
  assert.ok(truncatedMulti.text.length <= 300);
  assert.ok(
    truncatedMulti.text.endsWith("直接回「选A」或「选B」（多条待办时可附短码，如「选A 3255」），回「取消」中止。"),
    `Multi-option footer was clipped: ${truncatedMulti.text}`,
  );

  const longSingleBody = `${"这是一段非常详细的审批风险说明。".repeat(80)}\n\n回「确认 3255」批准执行，回「取消」中止。`;
  const truncatedSingle = truncatePlainTextForBridge(longSingleBody, 300);
  assert.equal(truncatedSingle.truncated, true);
  assert.ok(truncatedSingle.text.length <= 300);
  assert.ok(
    truncatedSingle.text.endsWith("回「确认 3255」批准执行，回「取消」中止。"),
    `Single-approval footer was clipped: ${truncatedSingle.text}`,
  );

  // 2. Approval event where options are in `details` (payloadPreview) -> auto-attached to WeChat plainText
  const delivered: any[] = [];
  const bridge = new ChannelBridgeController({
    getSettings: () => ({
      channelBridgeEnabled: true,
      channelBridgeOutboundUrl: "http://127.0.0.1:19996/hook",
      channelBridgeOutboundToken: "",
      channelBridgeInboundToken: "secret-t042",
      channelBridgeForwardEvents: ["proactive", "approval", "assistant_reply"],
      channelBridgeQuietHoursEnabled: false,
      channelBridgeQuietHoursStart: "23:30",
      channelBridgeQuietHoursEnd: "08:00",
    }),
    fetchImpl: (async (_u: any, init: any) => {
      delivered.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
    coalesceWindowMs: 0,
  });

  await bridge.enqueueOutbound({
    event: "approval",
    messageId: "m_apr_opts",
    butlerName: "Paseo Bot",
    text: "AlphaCommerce 请求调整实盘仓位上限，请确认。",
    details: [
      "- 方案 A（推荐）：提至 15% 并加 3% 移动止损",
      "- 方案 B（备选）：维持 10% 上限不变",
    ].join("\n"),
    approvalId: "apr_t042_001",
    bypassQuietHours: true,
  });

  assert.equal(delivered.length, 1);
  assert.ok(delivered[0].plainText.includes("方案 A（推荐）"));
  assert.ok(delivered[0].plainText.includes("方案 B（备选）"));
  assert.match(delivered[0].plainText, /确认 \d{4}/);
});

test("T-042: end-to-end engine turn.after suppresses 1139 false positive and preserves 3255 options in WeChat outbound", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t042-e2e-"));
  const store = new BotStateStore(tmpDir);
  const outboundPayloads: any[] = [];
  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: (async (_url: any, init: any) => {
      outboundPayloads.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
    bridgeCoalesceWindowMs: 0,
  });

  try {
    const hooks: Record<string, (...args: any[]) => any> = {};
    const fakeServer = {
      addHook(name: string, fn: (...args: any[]) => any) {
        hooks[name] = fn;
        return () => undefined;
      },
    } as unknown as PluginServerContext;

    await engine.start(
      fakeServer,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: tmpDir,
            memoryFilePath: path.join(tmpDir, "MEMORY.md"),
            webhookEnabled: false,
            desktopNotify: false,
            channelBridgeEnabled: true,
            channelBridgeOutboundUrl: "http://127.0.0.1:19995/hook",
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

    const turnAfter = hooks["agent.turn.after"];
    assert.ok(turnAfter);

    const makeFakePaseo = (replyText: string, turnId: string) =>
      ({
        agents: {
          ref: () => ({
            current: () => ({ labels: { company: "AlphaCommerce", role: "lead" } }),
            refresh: async () => ({
              agent: { id: "mp_lead_1", labels: { company: "AlphaCommerce", role: "lead" } },
            }),
            timeline: {
              refetch: async () => ({
                entries: [
                  {
                    turnId,
                    item: { type: "assistant_message", text: replyText },
                  },
                ],
              }),
            },
          }),
        },
      }) as unknown as PaseoApi;

    // Case 1: 1139-style pure governance report -> MUST NOT emit pending-decision alert
    await turnAfter(
      {
        agent: {
          id: "mp_lead_1",
          title: "项目负责人",
          cwd: tmpDir,
          background: false,
          labels: { company: "AlphaCommerce", role: "lead" },
        },
        turnId: "t1",
        outcome: { kind: "completed" },
      },
      {
        paseo: makeFakePaseo(
          "已记入集团 ADR-017 规范铁律：后续凡涉及需要老板拍板的方案 A / 方案 B 选项，必须完整保留选项说明与推荐项，无需回复。",
          "t1",
        ),
      },
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(outboundPayloads.length, 0, "Governance report must NOT trigger pending-decision push");

    // Case 2: 3255-style genuine escalation with long background + Option A / Option B -> MUST preserve both options & 4-digit code
    const realEscalate = [
      "[ESCALATE] 升级请求董事会（老板）拍板 · ADR-008",
      "- 触发原因：实盘策略仓位上限调整需老板审批。",
      "- 关键背景：近 30 天多只标的触及 10% 上限导致收益受限，量化回测与风控压测均已完成，详见研究报告，现需在两套仓位参数间择一执行。",
      "- 方案 A（推荐）：单票上限提至 15%，叠加 3% 移动止损。",
      "- 方案 B（备选）：维持 10% 上限不变，仅扩大股票池。",
      "- 决策落盘路径：已预登记至 .company/decisions.md，请老板批示选 A 或 B。",
    ].join("\n");

    await turnAfter(
      {
        agent: {
          id: "mp_lead_1",
          title: "项目负责人",
          cwd: tmpDir,
          background: false,
          labels: { company: "AlphaCommerce", role: "lead" },
        },
        turnId: "t2",
        outcome: { kind: "completed" },
      },
      { paseo: makeFakePaseo(realEscalate, "t2") },
    );
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(outboundPayloads.length, 1);
    const sentText: string = outboundPayloads[0].plainText;
    assert.ok(sentText.includes("方案 A（推荐）"), `WeChat outbound missing Option A: ${sentText}`);
    assert.ok(sentText.includes("方案 B（备选）"), `WeChat outbound missing Option B: ${sentText}`);
    assert.match(sentText, /直接回「选A」或「选B」（多条待办时可附短码，如「选A \d{4}」），回「取消」中止。/, `WeChat outbound missing unambiguous multi-option footer: ${sentText}`);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
