import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  AgentCardRegistry,
  shouldAcceptL1SuggestedCwd,
  type LoadedAgentCard,
} from "../server/agent-cards.ts";
import {
  AgentRequestCorrelationQueue,
  MAX_AUTO_REROUTES,
  detectMisroutedRejection,
  detectPendingDecisionFromReply,
  extractRerouteTargetHints,
} from "../server/bridge.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { isCompanyLeadSessionRequest, registerBotAgentTools } from "../server/tools.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-051: all AI Company Leads get list_projects + handoff_to_project_lead while regular depts keep minimal approval-only tool", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t051-tools-"));
  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store, bridgeHeartbeatMs: 0 });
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
        },
      }),
      subscribe: () => () => undefined,
    } as any);
    registerBotAgentTools(fakeServer, engine);

    const openBefore = hooks["agent.open.before"];
    assert.ok(openBefore);

    // Pure predicate checks
    assert.equal(isCompanyLeadSessionRequest({ company: "Alpha", role: "lead" }), true);
    assert.equal(isCompanyLeadSessionRequest({ company: "Alpha", role: "coordinator" }), true);
    assert.equal(isCompanyLeadSessionRequest({ company: "Alpha", "paseo-company/role": "lead" }), true);
    assert.equal(isCompanyLeadSessionRequest({ company: "Alpha", dept: "butler-lead" }), true);
    assert.equal(isCompanyLeadSessionRequest({ company: "Alpha", dept: "backend" }, "项目负责人"), true);
    assert.equal(isCompanyLeadSessionRequest({ company: "Alpha", dept: "backend" }, "后台研发组"), false);

    // Untracked AI Company Lead gets all 3 tools
    const leadRes = await openBefore(
      {
        request: {
          cwd: tmpDir,
          purpose: "interactive",
          background: false,
          labels: { company: "AlphaCommerce", role: "lead" },
          metadata: {},
          tools: [],
        },
      },
      { paseo: {} },
    );
    assert.deepEqual(
      leadRes.tools.map((t: { name: string }) => t.name),
      [
        "paseo_bot_request_approval",
        "paseo_bot_list_projects",
        "paseo_bot_handoff_to_project_lead",
      ],
    );
    assert.match(
      (leadRes.appendSystemPrompt ?? []).join("\n"),
      /paseo_bot_handoff_to_project_lead/,
    );

    // Regular company department keeps minimal approval-only tool
    const deptRes = await openBefore(
      {
        request: {
          cwd: tmpDir,
          purpose: "interactive",
          background: false,
          labels: { company: "AlphaCommerce", dept: "backend" },
          metadata: {},
          tools: [],
        },
      },
      { paseo: {} },
    );
    assert.deepEqual(
      deptRes.tools.map((t: { name: string }) => t.name),
      ["paseo_bot_request_approval"],
    );
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-051: detectMisroutedRejection, extractRerouteTargetHints, and pending-decision suppression", () => {
  // Real incident sample (AlphaCommerce rejecting HK stock holdings query)
  const realRejection =
    "**结论：本次请求被误路由到了 `电商自动采购系统 · AlphaCommerce`（`/home/demo/Documents/AlphaCommerce`），非本项目业务，未作越界查改，请 Paseo Bot 改派至对应项目核查。**\n\n请问是否需要我继续处理其他事项？";
  assert.equal(detectMisroutedRejection(realRejection), true);
  assert.equal(
    detectPendingDecisionFromReply(realRejection),
    false,
    "Misroute rejection MUST NOT be captured as pending decision",
  );
  const noTargetHints = extractRerouteTargetHints(realRejection, {
    excludeCwds: ["/home/demo/Documents/AlphaCommerce"],
    excludeNames: ["AlphaCommerce"],
  });
  assert.deepEqual(noTargetHints.targets, []);

  // Rejection with explicit target project path & name
  const targetedRejection =
    "本次请求被误路由至 `AlphaCommerce`（`/home/demo/Documents/AlphaCommerce`），不属于本项目职责，建议改派至 `chat-companion-bot`（`/home/demo/Documents/chat-companion-bot`）的负责人（Lead ID: `9e6b5e38-f894-46a0-96c8-6c73df4115c8`）核查。";
  assert.equal(detectMisroutedRejection(targetedRejection), true);
  const hints = extractRerouteTargetHints(targetedRejection, {
    excludeCwds: ["/home/demo/Documents/AlphaCommerce"],
    excludeNames: ["AlphaCommerce"],
  });
  assert.ok(hints.targets.includes("/home/demo/Documents/chat-companion-bot"));
  assert.ok(hints.targets.includes("chat-companion-bot"));
  assert.ok(hints.agentIds.includes("9e6b5e38-f894-46a0-96c8-6c73df4115c8"));

  // Normal completion report discussing a routing fix MUST NOT trigger misroute rejection
  const normalReport =
    "已完成 T-051 误路由自动改派安全网开发并通过 115/115 项回归测试，插件热重载 running。";
  assert.equal(detectMisroutedRejection(normalReport), false);

  // Queue persists originalPrompt, rerouteCount, visitedCwds
  const queue = new AgentRequestCorrelationQueue();
  const req = queue.enqueue({
    agentId: "agt_a",
    cwd: "/tmp/proj-a",
    originChannel: "wechat",
    replyToExternalId: "wx_1",
    taskTitle: "查持仓",
    originalPrompt: "示例港股持仓变动这个需求修复了吗",
    rerouteCount: 1,
    visitedCwds: ["/tmp/proj-0"],
  });
  assert.equal(req.originalPrompt, "示例港股持仓变动这个需求修复了吗");
  assert.equal(req.rerouteCount, 1);
  assert.ok(req.visitedCwds.includes(path.resolve("/tmp/proj-0")));
  assert.ok(req.visitedCwds.includes(path.resolve("/tmp/proj-a")));
});

test("T-051: end-to-end zero-confirmation auto-reroute (tool handoff swallow, plain-text target reroute, butler-general fallback, and anti-loop guardrails)", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t051-e2e-"));
  const homeDir = path.join(tmpDir, "home");
  const projADir = path.join(tmpDir, "AlphaCommerce");
  const projBDir = path.join(tmpDir, "chat-companion-bot");
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(projADir, { recursive: true });
  await fs.mkdir(projBDir, { recursive: true });

  const store = new BotStateStore(tmpDir);
  const outboundPayloads: Array<Record<string, any>> = [];
  const engine = new ProactiveEngine({
    store,
    bridgeHeartbeatMs: 0,
    bridgeFetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.body && typeof init.body === "string") {
        outboundPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });

  const sentPrompts = new Map<string, string[]>();
  const spawnedGeneralPrompts: string[] = [];

  const mockAgents: Record<
    string,
    { id: string; cwd: string; title: string; labels: Record<string, string>; status: string }
  > = {
    lead_a: {
      id: "lead_a",
      cwd: projADir,
      title: "AlphaCommerce · 项目负责人",
      labels: { company: "AlphaCommerce", role: "lead" },
      status: "idle",
    },
    lead_b: {
      id: "lead_b",
      cwd: projBDir,
      title: "ChatCompanion · 项目负责人",
      labels: { company: "ChatCompanion · 社区伴侣", role: "lead" },
      status: "idle",
    },
  };

  const makeMockHandle = (id: string) => ({
    id,
    refresh: async () => ({
      agent: {
        ...(mockAgents[id] ?? {
          id,
          cwd: homeDir,
          title: "通用咨询",
          labels: { "paseo-bot/role": "butler-general" },
          status: "idle",
        }),
        archivedAt: null,
        workspaceId: `wks_${id}`,
      },
    }),
    send: async (text: string) => {
      const list = sentPrompts.get(id) ?? [];
      list.push(text);
      sentPrompts.set(id, list);
    },
    waitForFinish: async () => ({ status: "idle", lastMessage: "ok" }),
    archive: async () => undefined,
    timeline: { refetch: async () => ({ entries: [] }) },
  });

  const mockPaseo = {
    agents: {
      list: async () => ({
        entries: Object.values(mockAgents).map((a) => ({
          agent: {
            id: a.id,
            cwd: a.cwd,
            title: a.title,
            labels: a.labels,
            status: a.status,
            archivedAt: null,
            updatedAt: new Date().toISOString(),
            workspaceId: `wks_${a.id}`,
          },
        })),
      }),
      ref: (id: string) => makeMockHandle(id),
      create: async (opts: any) => {
        const id = `gen_${spawnedGeneralPrompts.length + 1}`;
        spawnedGeneralPrompts.push(String(opts.initialPrompt ?? opts.prompt ?? ""));
        mockAgents[id] = {
          id,
          cwd: opts.cwd || homeDir,
          title: opts.title ?? "通用咨询",
          labels: opts.labels ?? {},
          status: "running",
        };
        return makeMockHandle(id);
      },
    },
    workspaces: {
      list: async () => ({
        workspaces: [
          { id: "wks_lead_a", cwd: projADir, title: "AlphaCommerce" },
          { id: "wks_lead_b", cwd: projBDir, title: "chat-companion-bot" },
        ],
      }),
      open: async (opts: any) => ({
        id: "wks_home",
        cwd: opts?.cwd || homeDir,
        agents: {
          create: async (req: any) => {
            const id = `gen_${spawnedGeneralPrompts.length + 1}`;
            spawnedGeneralPrompts.push(String(req.initialPrompt ?? req.prompt ?? ""));
            mockAgents[id] = {
              id,
              cwd: req.cwd || opts?.cwd || homeDir,
              title: req.title ?? "通用咨询",
              labels: req.labels ?? {},
              status: "running",
            };
            return makeMockHandle(id);
          },
        },
      }),
    },
    providers: {
      list: async () => ({ providers: [] }),
    },
  } as unknown as PaseoApi;

  try {
    const fakeServer = {
      addHook() {
        return () => undefined;
      },
    } as unknown as PluginServerContext;

    await engine.start(fakeServer, {
      read: async () => ({
        status: "ready" as const,
        values: {
          ...DEFAULT_BOT_SETTINGS,
          homeCwd: homeDir,
          memoryFilePath: path.join(tmpDir, "MEMORY.md"),
          webhookEnabled: false,
          desktopNotify: false,
          channelBridgeEnabled: true,
          channelBridgeOutboundUrl: "http://127.0.0.1:19999/mock-wechat",
          channelBridgeCoalesceSec: 0,
        },
      }),
      subscribe: () => () => undefined,
    } as any);
    engine.attachPaseo(mockPaseo);

    // Scenario 1: Lead proactively calls `handoffToProjectLead` -> safety net swallows rejection wall & emits 1 concise WeChat notice
    engine.recordAgentOrigin("lead_a", {
      originChannel: "wechat",
      replyToExternalId: "wx_101",
      taskTitle: "示例港股持仓变动",
      cwd: projADir,
      originalPrompt: "示例港股持仓变动这个需求修复了吗",
      rerouteCount: 0,
      visitedCwds: [projADir],
    });
    const toolRes = await engine.handoffToProjectLead({
      targetProject: projBDir,
      title: "示例港股持仓变动核查",
      findings: "误派到 AlphaCommerce，实属社区伴侣项目",
      requestedAction: "示例港股持仓变动这个需求修复了吗",
      callerAgentId: "lead_a",
    });
    assert.equal(toolRes.ok, true);
    assert.equal(toolRes.leadAgentId, "lead_b");
    assert.equal(toolRes.inheritedOriginChannel, "wechat");

    const handledTool = await engine.handleTurnMisrouteSafetyNet({
      agentId: "lead_a",
      cwd: projADir,
      fromGroupName: "AlphaCommerce",
      latestReply: "长篇拒单说明：非本项目职责，已为您转交至社区伴侣...",
      cleanedReply: "长篇拒单说明：非本项目职责，已为您转交至社区伴侣...",
      outcomeKind: "completed",
      allowCwdFallback: true,
    });
    assert.equal(handledTool, true);
    await new Promise((r) => setTimeout(r, 30));
    const notice1 = outboundPayloads[outboundPayloads.length - 1];
    assert.ok(notice1, "Should push 1 concise reroute notice to WeChat");
    assert.match(notice1.text, /刚才走偏到「AlphaCommerce」了，已自动改派给「.*」继续查/);
    assert.doesNotMatch(notice1.text, /长篇拒单说明/);

    // Verify anti-loop: Lead B trying to ping-pong back to already-visited projADir is blocked!
    const pingPongRes = await engine.handoffToProjectLead({
      targetProject: projADir,
      title: "反向踢回测试",
      findings: "测试乒乓",
      requestedAction: "踢回 AlphaCommerce",
      callerAgentId: "lead_b",
    });
    assert.equal(pingPongRes.ok, false);
    assert.match(pingPongRes.message, /乒乓死循环/);

    // Scenario 2: Lead A replies with plain-text rejection naming projBDir -> zero-confirmation auto-reroute to Lead B
    sentPrompts.clear();
    outboundPayloads.length = 0;
    engine.recordAgentOrigin("lead_a", {
      originChannel: "wechat",
      replyToExternalId: "wx_102",
      taskTitle: "查港股分析",
      cwd: projADir,
      originalPrompt: "示例港股持仓变动分析修好了吗",
      rerouteCount: 0,
      visitedCwds: [projADir],
    });
    const plainTargeted =
      "**结论：本次请求被误路由到了 `AlphaCommerce`，非本项目业务，未作越界查改，请 Paseo Bot 改派至 `chat-companion-bot` 核查。**";
    const handledPlainTarget = await engine.handleTurnMisrouteSafetyNet({
      agentId: "lead_a",
      cwd: projADir,
      fromGroupName: "AlphaCommerce",
      latestReply: plainTargeted,
      cleanedReply: plainTargeted,
      outcomeKind: "completed",
      allowCwdFallback: true,
    });
    assert.equal(handledPlainTarget, true);
    assert.equal((sentPrompts.get("lead_b") ?? []).length, 1, "Lead B should receive auto-rerouted prompt");
    assert.match(sentPrompts.get("lead_b")![0], /示例港股持仓变动分析修好了吗/);
    await new Promise((r) => setTimeout(r, 30));
    const notice2 = outboundPayloads[outboundPayloads.length - 1];
    assert.match(notice2.text, /已自动改派给/);
    assert.doesNotMatch(notice2.text, /未作越界查改/);

    // Scenario 3: Lead A replies with plain-text rejection WITHOUT explicit target -> auto-fallback to resident butler-general
    outboundPayloads.length = 0;
    const beforeGeneralCount = spawnedGeneralPrompts.length;
    engine.recordAgentOrigin("lead_a", {
      originChannel: "wechat",
      replyToExternalId: "wx_103",
      taskTitle: "示例港股持仓变动",
      cwd: projADir,
      originalPrompt: "这个需求修复了吗，新的推送可以正常分析了吗",
      rerouteCount: 0,
      visitedCwds: [projADir],
    });
    const plainNoTarget =
      "**结论：本次请求被误路由到了 `电商自动采购系统 · AlphaCommerce`（`/home/demo/Documents/AlphaCommerce`），非本项目业务，未作越界查改，请 Paseo Bot 改派至对应项目核查。**";
    const handledFallback = await engine.handleTurnMisrouteSafetyNet({
      agentId: "lead_a",
      cwd: projADir,
      fromGroupName: "AlphaCommerce",
      latestReply: plainNoTarget,
      cleanedReply: plainNoTarget,
      outcomeKind: "completed",
      allowCwdFallback: true,
    });
    assert.equal(handledFallback, true);
    assert.equal(
      spawnedGeneralPrompts.length,
      beforeGeneralCount + 1,
      "Should fall back to resident butler-general",
    );
    assert.match(spawnedGeneralPrompts[spawnedGeneralPrompts.length - 1], /这个需求修复了吗/);
    await new Promise((r) => setTimeout(r, 30));
    const notice3 = outboundPayloads[outboundPayloads.length - 1];
    assert.match(notice3.text, /已自动转回通用管家继续帮你核查/);

    // Scenario 4: Reroute limit (MAX_AUTO_REROUTES) stops further auto-rerouting cleanly
    outboundPayloads.length = 0;
    const beforeLimitGeneral = spawnedGeneralPrompts.length;
    engine.recordAgentOrigin("lead_a", {
      originChannel: "wechat",
      replyToExternalId: "wx_104",
      taskTitle: "超限测试",
      cwd: projADir,
      originalPrompt: "测试死循环上限",
      rerouteCount: MAX_AUTO_REROUTES,
      visitedCwds: [projADir, projBDir],
    });
    const handledLimit = await engine.handleTurnMisrouteSafetyNet({
      agentId: "lead_a",
      cwd: projADir,
      fromGroupName: "AlphaCommerce",
      latestReply: plainNoTarget,
      cleanedReply: plainNoTarget,
      outcomeKind: "completed",
      allowCwdFallback: true,
    });
    assert.equal(handledLimit, true);
    assert.equal(
      spawnedGeneralPrompts.length,
      beforeLimitGeneral,
      "MUST NOT spawn another reroute once MAX_AUTO_REROUTES is reached",
    );
    await new Promise((r) => setTimeout(r, 30));
    const notice4 = outboundPayloads[outboundPayloads.length - 1];
    assert.match(notice4.text, /连续自动改派了/);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-051: shouldAcceptL1SuggestedCwd blocks L1 blind-guess of AlphaCommerce for HK stock holdings query even without negativeTags", async () => {
  const alphaCommerceCard: LoadedAgentCard = {
    cwd: "/tmp/ws/AlphaCommerce",
    cardPath: "/tmp/ws/AlphaCommerce/.company/agent-card.json",
    mtimeMs: 1,
    card: {
      version: 1,
      company: "电商自动采购系统 · AlphaCommerce",
      summary: "Amazon 到 BFMR / BuyingGroup 跨境采购套利自动化系统",
      tags: ["Amazon采购", "BFMR", "BuyingGroup", "AdsPower", "报单", "锁单"],
      utterances: ["查一下今天 BFMR 有哪些值得上车的 Deal", "同步美亚追踪号到 BG"],
      // Even BEFORE negativeTags had '示例港股', L1 blind guess MUST be rejected!
      negativeTags: ["PP卡", "信用卡权益"],
    },
  };
  const companionCard: LoadedAgentCard = {
    cwd: "/tmp/ws/chat-companion-bot",
    cardPath: "/tmp/ws/chat-companion-bot/.company/agent-card.json",
    mtimeMs: 1,
    card: {
      version: 1,
      company: "ChatCompanion · 社区伴侣",
      summary: "微信群聊机器人，持仓变动原生引用行情分析",
      tags: ["ChatCompanion", "社区伴侣", "chat-companion-bot", "持仓变动引用分析"],
      utterances: ["机器人推送持仓变更到群里时结合行情发引用分析"],
      negativeTags: ["BFMR", "Amazon采购"],
    },
  };

  const hkQuery =
    "[引用：【示例港股持仓变动】 建仓 - 09630 芯碁微装 清仓 - 03441] 这个需求修复了吗，问题是什么，新的推送可以正常分析了吗";

  const rejected = shouldAcceptL1SuggestedCwd({
    suggestedCwd: "/tmp/ws/AlphaCommerce",
    userQuery: hkQuery,
    cards: [alphaCommerceCard, companionCard],
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, "below_card_low_confidence");

  // When user explicitly mentions AlphaCommerce or BFMR deal, it MUST be accepted
  const explicitOk = shouldAcceptL1SuggestedCwd({
    suggestedCwd: "/tmp/ws/AlphaCommerce",
    userQuery: "帮我查一下今天 BFMR 上车的 Deal 报单状态",
    cards: [alphaCommerceCard, companionCard],
  });
  assert.equal(explicitOk.accepted, true);

  // Verify AgentCardRegistry smoke compatibility
  const reg = new AgentCardRegistry();
  assert.deepEqual(await reg.discover([]), []);
});
