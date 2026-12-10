import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildMagicLinkApprovalPushText } from "../server/bridge.ts";
import {
  ProactiveEngine,
  isSyntheticTestSourceAgentId,
  resolveFriendlyProjectGroupName,
} from "../server/engine.ts";
import {
  buildConclusionSummary,
  evaluateWorkerTurnForStream,
} from "../server/router.ts";
import { BotStateStore } from "../server/storage.ts";
import { registerBotAgentTools } from "../server/tools.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("ISS-008: all native Paseo schedules receive reporting tools and publish directly instead of falling into scoutOutcomes black hole", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t052-iss008-"));
  const store = new BotStateStore(tmpDir);
  const outboundPayloads: Array<Record<string, any>> = [];
  const engine = new ProactiveEngine({
    store,
    bridgeHeartbeatMs: 0,
    bridgeCoalesceWindowMs: 0,
    bridgeFetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.body && typeof init.body === "string") {
        outboundPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });
  const hooks: Record<string, (ev: any, ctx: any) => Promise<any>> = {};

  try {
    const fakeServer = {
      addHook(name: string, fn: (ev: any, ctx: any) => Promise<any>) {
        hooks[name] = fn;
        return () => undefined;
      },
    } as unknown as PluginServerContext;

    await engine.start(fakeServer, {
      read: async () => ({
        status: "ready" as const,
        values: {
          ...DEFAULT_BOT_SETTINGS,
          homeCwd: tmpDir,
          memoryFilePath: path.join(tmpDir, "MEMORY.md"),
          injectToolsGlobally: false,
          webhookEnabled: false,
          desktopNotify: false,
          channelBridgeEnabled: true,
          channelBridgeOutboundUrl: "http://127.0.0.1:19999/mock-wechat",
          channelBridgeQuietHoursEnabled: false,
          channelBridgeCoalesceSec: 0,
        },
      }),
      subscribe: () => () => undefined,
    } as any);
    registerBotAgentTools(fakeServer, engine);

    const openBefore = hooks["agent.open.before"];
    assert.ok(openBefore);

    // 1. Any native schedule run (not just BOT_HEALTH_SCHEDULE_NAME) receives report_outcome, request_approval, memory_read
    const schedRes = await openBefore(
      {
        request: {
          cwd: tmpDir,
          purpose: "interactive",
          background: true,
          labels: {
            "paseo.schedule-id": "4980c780",
            "paseo.schedule-run": "run_001",
          },
          metadata: {},
          tools: [],
        },
      },
      { paseo: {} },
    );
    assert.ok(schedRes);
    const toolNames = schedRes.tools.map((t: { name: string }) => t.name);
    assert.ok(toolNames.includes("paseo_bot_report_outcome"));
    assert.ok(toolNames.includes("paseo_bot_request_approval"));
    assert.ok(toolNames.includes("paseo_bot_memory_read"));

    const reportTool = schedRes.tools.find(
      (t: { name: string }) => t.name === "paseo_bot_report_outcome",
    );
    assert.ok(reportTool);

    // 2. Native schedule agent is NOT engine-managed scout -> calling report_outcome(notify) publishes directly to state & WeChat
    const schedAgentId = "62cda27d-e164-4a7a-90d0-e562ac55da09";
    assert.equal(engine.isManagedScoutAgent(schedAgentId), false);
    await reportTool.execute(
      {
        level: "notify",
        title: "推送质量复盘发现 2 项异常",
        summary: "发现原生定时计划汇报断路与拍板选项缺失，已登记待修复。",
        details: "完整量化复盘报告已落盘。",
      },
      {
        agent: {
          id: schedAgentId,
          background: true,
          cwd: tmpDir,
          title: "推送质量复盘",
          workspaceId: "wks_sched",
        },
        paseo: {},
      },
    );

    const pushedMsg = store.get().messages.find((m) => m.agentId === schedAgentId);
    assert.ok(pushedMsg, "Native schedule notify outcome MUST persist into state.json#messages");
    assert.equal(pushedMsg!.kind, "proactive");
    assert.match(pushedMsg!.text, /原生定时计划汇报断路/);
    assert.ok(
      pushedMsg!.links.some((l) => l.url === `paseo://agent/${schedAgentId}`),
      "Published schedule bubble should include origin session jump link",
    );

    await new Promise((r) => setTimeout(r, 30));
    assert.ok(
      outboundPayloads.some((p) => String(p.text ?? "").includes("原生定时计划汇报断路")),
      "Native schedule notify outcome MUST forward to external channel bridge",
    );

    // 3. Silent outcome from native schedule does NOT pollute messages or external bridge
    const msgCountBeforeSilent = store.get().messages.length;
    const outboundBeforeSilent = outboundPayloads.length;
    await reportTool.execute(
      {
        level: "silent",
        summary: "全部指标达标，静默退出。",
      },
      {
        agent: {
          id: "77cda27d-e164-4a7a-90d0-e562ac55da11",
          background: true,
          cwd: tmpDir,
          title: "推送质量复盘",
        },
        paseo: {},
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.get().messages.length, msgCountBeforeSilent);
    assert.equal(outboundPayloads.length, outboundBeforeSilent);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ISS-009: Magic Link multi-option preserves option descriptions, deduplicates title===sourceGroup, and pushFeed guarantees paseo://agent link", async () => {
  const pushText = buildMagicLinkApprovalPushText({
    sourceGroup: "旧社区机器人工作室 · LegacyChat",
    title: "旧社区机器人工作室 · LegacyChat",
    linkUrl: "https://approve.example.com/a/token123",
    shortCode: "5327",
    options: [
      { label: "方案 A（推荐）", description: "按 PID + 微秒后缀隔离日志文件，彻底消除并发覆盖" },
      { label: "方案 B（备选）", description: "加文件互斥锁串行写入同一日志，保留单文件结构" },
    ],
    fallbackSummary: "并发 agy CLI 日志同秒覆盖需要选择隔离方案。",
    kind: "decision",
  });

  // No title===sourceGroup duplication
  assert.doesNotMatch(
    pushText,
    /旧社区机器人工作室 · LegacyChat有 2 个方案待你拍板：旧社区机器人工作室/,
  );
  // Preserves concrete option descriptions
  assert.match(pushText, /· 方案 A（推荐）：按 PID \+ 微秒后缀隔离日志文件/);
  assert.match(pushText, /· 方案 B（备选）：加文件互斥锁串行写入同一日志/);

  // pushFeed guarantees paseo://agent/<id> link even when summary/details contain no agent URL
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t052-iss009-"));
  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store, bridgeHeartbeatMs: 0 });
  try {
    const fakeServer = { addHook: () => () => undefined } as unknown as PluginServerContext;
    await engine.start(fakeServer, {
      read: async () => ({
        status: "ready" as const,
        values: {
          ...DEFAULT_BOT_SETTINGS,
          homeCwd: tmpDir,
          memoryFilePath: path.join(tmpDir, "MEMORY.md"),
          webhookEnabled: false,
          desktopNotify: false,
        },
      }),
      subscribe: () => () => undefined,
    } as any);

    const agentId = "9e6b5e38-f894-46a0-96c8-6c73df4115c8";
    await engine.pushFeed({
      level: "notify",
      title: "待你拍板：并发日志修复",
      summary: pushText,
      agentId,
      notifyDesktop: false,
      appendChiefTimeline: false,
    });
    const pushed = store.get().messages.find((m) => m.agentId === agentId);
    assert.ok(pushed);
    assert.ok(
      pushed!.links.some((l) => l.url === `paseo://agent/${agentId}`),
      "pushFeed MUST guarantee paseo://agent/<id> jump link",
    );
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ISS-010: buildConclusionSummary eliminates '：。' & dangling headings, strips dev jargon into details, and resolveFriendlyProjectGroupName avoids mid-word bilingual slicing", () => {
  const sampleReport = [
    "**`T-083` 结单简报：方案 A 已上线生效**（详见 [tasks.md](file:///home/demo/chat-companion-bot/.company/tasks.md#L100)）",
    "**修复内容（零改动 mo 侧）**：",
    "已完成持仓变动防重复推送修复（`portfolio_monitor.py`），pregate 6/6 · npm test 73/73 全部通过。",
    "**一调仓严格单条推送（不拆多条刷屏）**：",
  ].join("\n");

  const summary = buildConclusionSummary(sampleReport, "T-083 结单", 220);
  assert.doesNotMatch(summary.text, /[：:]\s*。/, "Must eliminate '：。' malformed punctuation");
  assert.doesNotMatch(summary.text, /[：:]\s*$/, "Must not end with dangling colon heading");
  assert.doesNotMatch(summary.text, /修复内容（零改动 mo 侧）/, "Must strip dangling colon subheading");
  assert.doesNotMatch(summary.text, /pregate|npm test|portfolio_monitor\.py|file:\/\/\//i, "Must strip dev/test jargon from main bubble");
  assert.ok(summary.details && summary.details.includes("portfolio_monitor.py"), "Full technical evidence preserved in details");

  // Bilingual company names preserve Chinese primary segment instead of mid-word truncation
  assert.equal(
    resolveFriendlyProjectGroupName({ companyName: "Paseo 管家工作室 · PaseoBot Studio" }),
    "Paseo 管家工作室",
  );
  assert.equal(
    resolveFriendlyProjectGroupName({ companyName: "Antigravity 开源协维小组 · AG-Upstream" }),
    "Antigravity 开源协维小组",
  );
  assert.equal(
    resolveFriendlyProjectGroupName({ companyName: "Agent Company 敏捷迭代组 · AC-Core" }),
    "Agent Company 敏捷迭代组",
  );
  assert.equal(
    resolveFriendlyProjectGroupName({ companyName: "差旅礼遇管家公司 · TravelConcierge" }),
    "差旅礼遇管家公司",
  );
});

test("ISS-011: intermediate sync turns are filtered and createApproval blocks synthetic test IDs & burst storms", async () => {
  const intermediateSamples = [
    "**后台沉淀同步（T-016 升级版已合入送审）**：运维组已合入并直交风控策略组复测终审。",
    "**后台沉淀同步（T-021 终审层已就绪）**：运维组已完成配置，待市场调研组复测终审。",
    "已收到跨项目转交，已派运维组（8a76c7b5）极速只读核查最新现场。待实证回传后立即汇报。",
    "已收到前端研发组对 agy 持续超时的只读核查结论，正在汇总下一步方案。",
  ];

  for (const sample of intermediateSamples) {
    const evalRes = evaluateWorkerTurnForStream({
      text: sample,
      title: "项目负责人",
      outcomeKind: "completed",
      pendingCoordinatorReport: true,
    });
    assert.equal(
      evalRes.shouldSync,
      false,
      `Intermediate coordinator sync should be filtered: ${sample}`,
    );
  }

  // Real release/completion still passes cleanly
  const realCompletion = evaluateWorkerTurnForStream({
    text: "方案 A 已正式上线生效，新持仓变动推送现已恢复单条精准分析。",
    title: "项目负责人",
    outcomeKind: "completed",
    pendingCoordinatorReport: true,
  });
  assert.equal(realCompletion.shouldSync, true);

  // Synthetic test sourceAgentId check
  assert.equal(isSyntheticTestSourceAgentId("lead-1"), true);
  assert.equal(isSyntheticTestSourceAgentId("sub-lead"), true);
  assert.equal(isSyntheticTestSourceAgentId("hub-lead"), true);
  assert.equal(isSyntheticTestSourceAgentId("9e6b5e38-f894-46a0-96c8-6c73df4115c8"), false);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t052-iss011-"));
  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store, bridgeHeartbeatMs: 0 });
  try {
    const fakeServer = { addHook: () => () => undefined } as unknown as PluginServerContext;
    await engine.start(fakeServer, {
      read: async () => ({
        status: "ready" as const,
        values: {
          ...DEFAULT_BOT_SETTINGS,
          homeCwd: tmpDir,
          memoryFilePath: path.join(tmpDir, "MEMORY.md"),
          webhookEnabled: false,
          desktopNotify: false,
        },
      }),
      subscribe: () => () => undefined,
    } as any);

    // 1. Synthetic sourceAgentId is rejected without writing to state
    await assert.rejects(
      () =>
        engine.createApproval({
          title: "Synthetic approval",
          actionSummary: "Should be blocked",
          riskLevel: "medium",
          followUpPrompt: "noop",
          cwd: tmpDir,
          sourceAgentId: "lead-1",
        }),
      /synthetic test sourceAgentId/i,
    );
    assert.equal(store.get().approvals.length, 0);

    // 2. Same-source same-title dedup returns existing approval
    const realSourceId = "9e6b5e38-f894-46a0-96c8-6c73df4115c8";
    const first = await engine.createApproval({
      title: "外发确认邮件",
      actionSummary: "准备发送一封确认邮件",
      riskLevel: "high",
      followUpPrompt: "send",
      cwd: tmpDir,
      sourceAgentId: realSourceId,
    });
    const dup = await engine.createApproval({
      title: "外发确认邮件",
      actionSummary: "准备发送一封确认邮件",
      riskLevel: "high",
      followUpPrompt: "send",
      cwd: tmpDir,
      sourceAgentId: realSourceId,
    });
    assert.equal(dup.id, first.id);
    assert.equal(store.get().approvals.length, 1);

    // 3. Burst rate limit (>3 distinct approvals within 10s from same source) is blocked
    await engine.createApproval({
      title: "操作 2",
      actionSummary: "摘要 2",
      riskLevel: "medium",
      followUpPrompt: "op2",
      cwd: tmpDir,
      sourceAgentId: realSourceId,
    });
    await engine.createApproval({
      title: "操作 3",
      actionSummary: "摘要 3",
      riskLevel: "medium",
      followUpPrompt: "op3",
      cwd: tmpDir,
      sourceAgentId: realSourceId,
    });
    await assert.rejects(
      () =>
        engine.createApproval({
          title: "操作 4（超限）",
          actionSummary: "摘要 4",
          riskLevel: "medium",
          followUpPrompt: "op4",
          cwd: tmpDir,
          sourceAgentId: realSourceId,
        }),
      /burst rate limit/i,
    );
    assert.equal(store.get().approvals.length, 3);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ISS-011 supplement: BotStateStore.load idempotently prunes synthetic test approvals and stale done acks without rebounding", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t052-prune-"));
  const statePath = path.join(tmpDir, "state.json");
  const staleIso = new Date(Date.now() - 30 * 60_000).toISOString();
  const freshIso = new Date().toISOString();
  try {
    await fs.writeFile(
      statePath,
      JSON.stringify({
        approvals: [
          {
            id: "apr_dirty",
            createdAt: staleIso,
            status: "pending",
            title: "Synthetic",
            actionSummary: "dirty",
            riskLevel: "medium",
            followUpPrompt: "noop",
            cwd: tmpDir,
            sourceAgentId: "lead-1",
          },
          {
            id: "apr_real",
            createdAt: staleIso,
            status: "pending",
            title: "Real Approval",
            actionSummary: "real",
            riskLevel: "high",
            followUpPrompt: "go",
            cwd: tmpDir,
            sourceAgentId: "9e6b5e38-f894-46a0-96c8-6c73df4115c8",
          },
        ],
        messages: [
          {
            id: "msg_dirty_apr",
            createdAt: staleIso,
            role: "assistant",
            kind: "approval",
            text: "dirty",
            images: [],
            links: [],
            quickActions: [],
            status: "done",
            approvalId: "apr_dirty",
            agentId: "lead-1",
            unread: false,
          },
          {
            id: "msg_stale_ack",
            createdAt: staleIso,
            role: "assistant",
            kind: "ack",
            text: "我先帮你查一下…",
            images: [],
            links: [],
            quickActions: [],
            status: "done",
            unread: false,
          },
          {
            id: "msg_fresh_chat",
            createdAt: freshIso,
            role: "assistant",
            kind: "chat",
            text: "正常对话保留",
            images: [],
            links: [],
            quickActions: [],
            status: "done",
            unread: false,
          },
        ],
        feed: [
          {
            id: "feed_dirty",
            createdAt: staleIso,
            level: "approval_required",
            title: "dirty",
            summary: "dirty",
            approvalId: "apr_dirty",
            agentId: "lead-1",
          },
        ],
      }),
      "utf8",
    );

    const store = new BotStateStore(tmpDir);
    const loaded = await store.load();
    assert.deepEqual(
      loaded.approvals.map((a) => a.id),
      ["apr_real"],
    );
    assert.deepEqual(
      loaded.messages.map((m) => m.id),
      ["msg_fresh_chat"],
    );
    assert.equal(loaded.feed.length, 0);

    // Reload from disk again to confirm persisted state stays clean (no rebound)
    const reloaded = await new BotStateStore(tmpDir).load();
    assert.equal(reloaded.approvals.length, 1);
    assert.equal(reloaded.messages.length, 1);
    assert.equal(reloaded.feed.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
