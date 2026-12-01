import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  ChannelBridgeController,
  detectPendingDecisionFromReply,
  isHighRiskOutboundBypass,
} from "../server/bridge.ts";
import { ProactiveEngine } from "../server/engine.ts";
import {
  isCompanyCoordinatorCandidate,
  parseCompanyCoordinatorFromRoster,
} from "../server/intent.ts";
import { BotStateStore } from "../server/storage.ts";
import { registerBotAgentTools } from "../server/tools.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-037: minimal-privilege callbackTools injects paseo_bot_request_approval for AI company & tracked sessions", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t037-tools-"));
  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store });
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
            injectToolsGlobally: false,
            webhookEnabled: false,
            desktopNotify: false,
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );
    registerBotAgentTools(fakeServer, engine);

    const openBefore = hooks["agent.open.before"];
    assert.ok(openBefore);

    // 1. AI Company Lead session with injectToolsGlobally=false & background=true -> gets approval + cross-project handoff tools (T-051)
    const leadRes = await openBefore(
      {
        request: {
          cwd: tmpDir,
          purpose: "interactive",
          background: true,
          labels: { company: "DemoStudio", role: "lead" },
          metadata: {},
          tools: [],
        },
      },
      { paseo: {} },
    );
    assert.ok(leadRes);
    assert.deepEqual(
      leadRes.tools.map((t: { name: string }) => t.name),
      [
        "paseo_bot_request_approval",
        "paseo_bot_list_projects",
        "paseo_bot_handoff_to_project_lead",
      ],
    );

    // 2. AI Company department session -> gets requestApprovalTool
    const deptRes = await openBefore(
      {
        request: {
          cwd: tmpDir,
          purpose: "interactive",
          background: false,
          labels: { company: "DemoStudio", dept: "backend" },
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

    // 3. Unrelated plain session when injectToolsGlobally=false -> gets no injected tools
    const plainRes = await openBefore(
      {
        request: {
          cwd: tmpDir,
          purpose: "interactive",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
        },
      },
      { paseo: {} },
    );
    assert.equal(plainRes, undefined);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-037: detectPendingDecisionFromReply & untracked AI company lead agent.turn.after callback", async () => {
  // Expanded decision patterns
  assert.equal(detectPendingDecisionFromReply("两种迁移策略已整理好，方案 A vs B 你看选哪个？"), true);
  assert.equal(detectPendingDecisionFromReply("本次发布涉及数据库结构变更，请拍板是否同意执行。"), true);
  assert.equal(detectPendingDecisionFromReply("请选择接下来的推进方向：先做性能优化还是先补单测？"), true);
  assert.equal(detectPendingDecisionFromReply("已闭环并完成全部测试，无需确认。"), false);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t037-lead-cb-"));
  const store = new BotStateStore(tmpDir);
  const outboundPayloads: any[] = [];
  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: (async (_url: any, init: any) => {
      outboundPayloads.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
    bridgeNowProvider: () => new Date("2026-11-30T01:30:00"), // inside quiet hours!
    bridgeCoalesceWindowMs: 60_000,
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
            channelBridgeOutboundUrl: "http://127.0.0.1:19999/hook",
            channelBridgeQuietHoursEnabled: true,
            channelBridgeQuietHoursStart: "23:30",
            channelBridgeQuietHoursEnd: "08:00",
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

    const turnAfter = hooks["agent.turn.after"];
    assert.ok(turnAfter);

    const fakePaseo = {
      agents: {
        ref: () => ({
          current: () => ({ labels: { company: "DemoStudio", role: "lead" } }),
          refresh: async () => ({
            agent: { id: "lead_agent_99", labels: { company: "DemoStudio", role: "lead" } },
          }),
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  turnId: "t1",
                  item: {
                    type: "assistant_message",
                    text: "新版本方案 A vs B 已评估完毕，你看选哪个？",
                  },
                },
              ],
            }),
          },
        }),
      },
    } as unknown as PaseoApi;

    // Note: lead_agent_99 is NOT in store.workers, yet must trigger callback + bypass quiet hours
    await turnAfter(
      {
        agent: {
          id: "lead_agent_99",
          title: "项目负责人",
          cwd: tmpDir,
          background: false,
          labels: { company: "DemoStudio", role: "lead" },
        },
        turnId: "t1",
        outcome: { kind: "completed" },
      },
      { paseo: fakePaseo },
    );

    // Wait a tick for void enqueueOutbound
    await new Promise((r) => setTimeout(r, 30));

    const msgs = engine.store.get().messages;
    assert.ok(msgs.some((m) => m.text.includes("直接回「选A」或「选B」") && /选A \d{4}/.test(m.text)));
    assert.equal(outboundPayloads.length, 1);
    assert.ok(outboundPayloads[0].plainText.includes("方案 A vs B"));
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-037: coordinator recognition supports both '项目负责人' and '大老板'", () => {
  const rosterNew = [
    "| 岗位 / 部门 | 模型 | 权限 | Agent ID | 岗位手册 | 状态 |",
    "|---|---|---|---|---|---|",
    "| **项目负责人** | `antigravity/gemini-4-neon` | `accept-edits` | `c43b05ff-3cef-42d7-9427-8c3ed8733f6b` | `.company/roles/lead.md` | 在线 |",
  ].join("\n");
  assert.deepEqual(parseCompanyCoordinatorFromRoster(rosterNew), {
    agentId: "c43b05ff-3cef-42d7-9427-8c3ed8733f6b",
    roleTitle: "项目负责人",
  });

  const rosterOld = [
    "| 岗位 / 部门 | 模型 | 权限 | Agent ID | 岗位手册 | 状态 |",
    "|---|---|---|---|---|---|",
    "| **大老板** | `antigravity/gemini-4-neon` | `accept-edits` | `11111111-2222-3333-4444-555555555555` | `.company/roles/lead.md` | 在线 |",
  ].join("\n");
  assert.deepEqual(parseCompanyCoordinatorFromRoster(rosterOld), {
    agentId: "11111111-2222-3333-4444-555555555555",
    roleTitle: "大老板",
  });

  assert.equal(
    isCompanyCoordinatorCandidate(
      { id: "a1", title: "项目负责人", cwd: "/tmp/demo", updatedAtMs: 100 },
      { hasCompanyDir: true },
    ),
    true,
  );
  assert.equal(
    isCompanyCoordinatorCandidate(
      { id: "a2", title: "大老板", cwd: "/tmp/demo", updatedAtMs: 100 },
      { hasCompanyDir: true },
    ),
    true,
  );
});

test("T-037 / ADR-014: bypassQuietHours, high-risk keywords, and POST /api/approval auth + callback loop", async () => {
  // 1. High-risk keywords & explicit bypassQuietHours
  assert.equal(isHighRiskOutboundBypass("proactive", "系统触发熔断保护，请人工接管"), true);
  assert.equal(isHighRiskOutboundBypass("proactive", "提交 L2 预算审批申请"), true);
  assert.equal(isHighRiskOutboundBypass("proactive", "收到一条高危告警"), true);
  assert.equal(isHighRiskOutboundBypass("proactive", "普通进度同步"), false);
  assert.equal(isHighRiskOutboundBypass("proactive", "普通进度同步", true), true);

  const delivered: any[] = [];
  const bridge = new ChannelBridgeController({
    getSettings: () => ({
      channelBridgeEnabled: true,
      channelBridgeOutboundUrl: "http://127.0.0.1:19998/hook",
      channelBridgeOutboundToken: "",
      channelBridgeInboundToken: "test-secret-token",
      channelBridgeForwardEvents: ["proactive", "approval", "assistant_reply"],
      channelBridgeQuietHoursEnabled: true,
      channelBridgeQuietHoursStart: "23:30",
      channelBridgeQuietHoursEnd: "08:00",
    }),
    fetchImpl: (async (_u: any, init: any) => {
      delivered.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
    nowProvider: () => new Date("2026-11-30T02:00:00"),
    coalesceWindowMs: 60_000,
  });

  const bypassRes = await bridge.enqueueOutbound({
    event: "proactive",
    messageId: "m_bypass",
    butlerName: "Paseo Bot",
    text: "自定义紧急通知",
    bypassQuietHours: true,
  });
  assert.equal(bypassRes.dispatched, true);
  assert.equal(delivered.length, 1);

  // 2. End-to-end POST /api/approval on ephemeral localhost port + WeChat confirmation callback to targetAgentId
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t037-http-"));
  const testPort = 18000 + Math.floor(Math.random() * 10000);
  const testToken = "bridge-inbound-test-token-2026";
  const store = new BotStateStore(tmpDir);
  const sentToAgents: Array<{ agentId: string; text: string }> = [];
  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: (async () => new Response("ok", { status: 200 })) as typeof fetch,
    bridgeNowProvider: () => new Date("2026-11-30T02:00:00"),
  });
  try {

    const fakeServer = {
      addHook() {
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
            webhookEnabled: true,
            webhookPort: testPort,
            desktopNotify: false,
            channelBridgeEnabled: true,
            channelBridgeOutboundUrl: "http://127.0.0.1:19997/hook",
            channelBridgeInboundToken: testToken,
            channelBridgeQuietHoursEnabled: true,
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

    engine.attachPaseo({
      agents: {
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentToAgents.push({ agentId, text });
          },
        }),
      },
    } as unknown as PaseoApi);

    const baseUrl = engine.getWebhookBaseUrl();
    assert.ok(baseUrl);

    // 2a. Unauthorized request -> 401
    const unauthRes = await fetch(`${baseUrl}/api/approval`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token",
        connection: "close",
      },
      body: JSON.stringify({ title: "预算审批", summary: "请求额外配额" }),
    });
    assert.equal(unauthRes.status, 401);
    await unauthRes.text();

    // 2b. Authorized request -> 201 { ok: true, approvalId, shortCode }
    const authRes = await fetch(`${baseUrl}/api/approval`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${testToken}`,
        connection: "close",
      },
      body: JSON.stringify({
        title: "L2 预算审批",
        summary: "演示项目组申请追加推理配额预算",
        riskLevel: "high",
        bypassQuietHours: true,
        targetAgentId: "target_lead_777",
        suggestedAction: "批准追加配额并继续执行",
      }),
    });
    assert.equal(authRes.status, 201);
    const payload = (await authRes.json()) as { ok: boolean; approvalId: string; shortCode: string };
    assert.equal(payload.ok, true);
    assert.ok(payload.approvalId.startsWith("apr_"));
    assert.match(payload.shortCode, /^\d{4}$/);

    // 2c. Owner replies "确认 <shortCode>" via external channel -> automatically notifies targetAgentId
    const inboundRes = await engine.handleInboundChannelMessage({
      channel: "wechat",
      externalMessageId: "ext_approve_1",
      text: `确认 ${payload.shortCode}`,
    });
    assert.equal(inboundRes.ok, true);
    assert.equal(inboundRes.action, "approval");
    assert.equal(sentToAgents.length, 1);
    assert.equal(sentToAgents[0].agentId, "target_lead_777");
    assert.ok(sentToAgents[0].text.includes("已批准"));
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
