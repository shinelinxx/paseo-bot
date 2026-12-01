import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  AgentRequestCorrelationQueue,
  extractBotRequestIds,
  formatBotRequestTag,
  stripBotRequestTags,
} from "../server/bridge.ts";
import { ProactiveEngine } from "../server/engine.ts";
import {
  buildNativeSchedulePromptWithGovernance,
  isCrossWorkspaceSchedule,
  sanitizeCrossWorkspaceScheduleFile,
} from "../server/schedules.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-039 (P0): cross-workspace schedule strips leaked Paseo Bot systemPrompt while homeCwd preserves it", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t039-sched-"));
  try {
    const homeDir = path.join(tmpDir, "KnowledgeBase");
    const projectDir = path.join(tmpDir, "demo-studio");
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });

    assert.equal(isCrossWorkspaceSchedule(projectDir, homeDir), true);
    assert.equal(isCrossWorkspaceSchedule(homeDir, homeDir), false);

    // Cross-workspace prompt stays pure without Paseo Bot governance bleed
    const crossPrompt = buildNativeSchedulePromptWithGovernance("每日执行业务巡检", "notify", [], {
      isCrossWorkspace: true,
    });
    assert.equal(crossPrompt, "每日执行业务巡检");

    // homeCwd schedule retains governance linkage
    const homePrompt = buildNativeSchedulePromptWithGovernance("每日整理收件箱", "notify", [], {
      isCrossWorkspace: false,
    });
    assert.ok(homePrompt.includes("paseo_bot_report_outcome"));

    const leakedSystemPrompt =
      "You are Paseo Bot handling a dedicated background task thread.\nYou share persistent memory (`MEMORY.md`) across all threads.";

    const crossFile = path.join(tmpDir, "cross-sched.json");
    await fs.writeFile(
      crossFile,
      JSON.stringify(
        {
          id: "cross-sched",
          name: "跨项目每日巡检",
          prompt: "执行独立业务巡检",
          cadence: { type: "cron", expression: "15 9 * * *", timezone: "Asia/Shanghai" },
          target: {
            type: "new-agent",
            config: {
              provider: "antigravity",
              model: "gemini-4-carbon",
              cwd: projectDir,
              systemPrompt: leakedSystemPrompt,
            },
          },
          runs: [{ id: "r1", status: "succeeded" }],
        },
        null,
        2,
      ),
      "utf8",
    );

    const homeFile = path.join(tmpDir, "home-sched.json");
    await fs.writeFile(
      homeFile,
      JSON.stringify(
        {
          id: "home-sched",
          name: "知识库巡检",
          prompt: "检查收件箱",
          target: {
            type: "new-agent",
            config: {
              provider: "antigravity",
              cwd: homeDir,
              systemPrompt: leakedSystemPrompt,
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const cleanCross = await sanitizeCrossWorkspaceScheduleFile(crossFile, homeDir);
    assert.equal(cleanCross.cleaned, true);
    const crossAfter = JSON.parse(await fs.readFile(crossFile, "utf8"));
    assert.equal("systemPrompt" in crossAfter.target.config, false);
    assert.equal(crossAfter.prompt, "执行独立业务巡检");
    assert.equal(crossAfter.target.config.cwd, projectDir);
    assert.equal(crossAfter.runs.length, 1);

    const cleanHome = await sanitizeCrossWorkspaceScheduleFile(homeFile, homeDir);
    assert.equal(cleanHome.cleaned, false);
    const homeAfter = JSON.parse(await fs.readFile(homeFile, "utf8"));
    assert.equal(homeAfter.target.config.systemPrompt, leakedSystemPrompt);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-040 (P1): concurrent WeChat + Desktop dispatches to same company Lead keep isolated channels and pending reports", async () => {
  assert.deepEqual(extractBotRequestIds("已完成 [BOT-REQ:req_abc123] 全部检查"), ["req_abc123"]);
  assert.equal(stripBotRequestTags("已完成 [BOT-REQ:req_abc123] 全部检查"), "已完成 全部检查");

  const q = new AgentRequestCorrelationQueue();
  const rWechat = q.enqueue({
    agentId: "lead_1",
    cwd: "/tmp/demo-co",
    originChannel: "wechat",
    replyToExternalId: "wx_001",
    taskTitle: "微信任务",
  });
  const rDesktop = q.enqueue({
    agentId: "lead_1",
    cwd: "/tmp/demo-co",
    originChannel: "paseo",
    taskTitle: "桌面任务",
  });

  // Desktop completes first out-of-order with [BOT-REQ] -> must match desktop, leave wechat intact
  const firstDone = q.resolveForTurn({
    agentId: "lead_1",
    cwd: "/tmp/demo-co",
    replyText: `桌面任务已上线 ${formatBotRequestTag(rDesktop.requestId)}`,
    consume: true,
  });
  assert.equal(firstDone.matched?.originChannel, "paseo");
  assert.equal(firstDone.remainingForAgent, 1);

  // WeChat completes second -> must still resolve to wechat + wx_001
  const secondDone = q.resolveForTurn({
    agentId: "lead_1",
    cwd: "/tmp/demo-co",
    replyText: `微信任务已发布 ${formatBotRequestTag(rWechat.requestId)}`,
    consume: true,
  });
  assert.equal(secondDone.matched?.originChannel, "wechat");
  assert.equal(secondDone.matched?.replyToExternalId, "wx_001");
  assert.equal(secondDone.remainingForAgent, 0);

  // End-to-end ProactiveEngine test: 2 concurrent dispatches + out-of-order completions
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t040-concurrent-"));
  const store = new BotStateStore(tmpDir);
  const outboundPayloads: any[] = [];
  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: (async (_u: any, init: any) => {
      outboundPayloads.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
    bridgeNowProvider: () => new Date("2026-11-30T14:00:00"),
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
            channelBridgeOutboundUrl: "http://127.0.0.1:19996/hook",
            channelBridgeQuietHoursEnabled: false,
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

    const projectCwd = path.join(tmpDir, "alpha-studio");
    await fs.mkdir(projectCwd, { recursive: true });

    const reqWechat = engine.recordAgentOrigin("lead_alpha", {
      originChannel: "wechat",
      replyToExternalId: "wx_msg_88",
      taskTitle: "核对权益",
      cwd: projectCwd,
    });
    const reqDesktop = engine.recordAgentOrigin("lead_alpha", {
      originChannel: "paseo",
      taskTitle: "更新配置",
      cwd: projectCwd,
    });

    await engine.store.mutate((draft) => {
      draft.workers.push({
        id: "coord_alpha",
        agentId: "lead_alpha",
        title: "Alpha项目组",
        cwd: projectCwd,
        provider: "antigravity/gemini-4-neon",
        isolation: "local",
        status: "running",
        goal: "concurrent tasks",
        notifyChiefOnFinish: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        pendingCoordinatorReport: true,
      });
    });

    const turnAfter = hooks["agent.turn.after"];
    assert.ok(turnAfter);

    const makeFakePaseo = (replyText: string) =>
      ({
        agents: {
          ref: () => ({
            current: () => ({ labels: { company: "AlphaStudio", role: "lead" } }),
            refresh: async () => ({
              agent: { id: "lead_alpha", labels: { company: "AlphaStudio", role: "lead" } },
            }),
            timeline: {
              refetch: async () => ({
                entries: [{ turnId: "t1", item: { type: "assistant_message", text: replyText } }],
              }),
            },
          }),
        },
      }) as unknown as PaseoApi;

    // 1. Desktop task finishes first -> routes to paseo, pendingCoordinatorReport MUST stay true!
    await turnAfter(
      {
        agent: {
          id: "lead_alpha",
          title: "项目负责人",
          cwd: projectCwd,
          background: false,
          labels: { company: "AlphaStudio", role: "lead" },
        },
        turnId: "t1",
        outcome: { kind: "completed" },
      },
      { paseo: makeFakePaseo(`配置更新已完成上线 ${formatBotRequestTag(reqDesktop)}`) },
    );
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(outboundPayloads.length, 1);
    assert.equal(outboundPayloads[0].source.originChannel, "paseo");
    assert.equal(engine.store.get().workers[0].pendingCoordinatorReport, true);

    // 2. WeChat task finishes second -> routes to wechat with replyToExternalId="wx_msg_88", no internal tag leak!
    await turnAfter(
      {
        agent: {
          id: "lead_alpha",
          title: "项目负责人",
          cwd: projectCwd,
          background: false,
          labels: { company: "AlphaStudio", role: "lead" },
        },
        turnId: "t1",
        outcome: { kind: "completed" },
      },
      { paseo: makeFakePaseo(`权益核对已完成并发布 ${formatBotRequestTag(reqWechat)}`) },
    );
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(outboundPayloads.length, 2);
    assert.equal(outboundPayloads[1].source.originChannel, "wechat");
    assert.equal(outboundPayloads[1].replyToExternalId, "wx_msg_88");
    assert.ok(!outboundPayloads[1].plainText.includes("BOT-REQ"));
    assert.equal(engine.store.get().workers[0].pendingCoordinatorReport, false);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-040 (P1): target Lead mid-flight rotate inherits original WeChat originChannel via requestId or same cwd", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t040-rotate-"));
  const store = new BotStateStore(tmpDir);
  const outboundPayloads: any[] = [];
  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: (async (_u: any, init: any) => {
      outboundPayloads.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
    bridgeNowProvider: () => new Date("2026-11-30T15:00:00"),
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
            channelBridgeQuietHoursEnabled: false,
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

    const projectCwd = path.join(tmpDir, "beta-studio");
    await fs.mkdir(projectCwd, { recursive: true });

    // Original Lead receives WeChat dispatch, then rotates away
    const reqId = engine.recordAgentOrigin("lead_old_archived", {
      originChannel: "wechat",
      replyToExternalId: "wx_rotate_77",
      taskTitle: "架构升级",
      cwd: projectCwd,
    });

    const turnAfter = hooks["agent.turn.after"];
    assert.ok(turnAfter);

    // New rotated Lead (lead_new_rotated) is NOT in store.workers, replies with [BOT-REQ:<id>]
    const fakePaseo = {
      agents: {
        ref: () => ({
          current: () => ({ labels: { company: "BetaStudio", role: "lead" } }),
          refresh: async () => ({
            agent: { id: "lead_new_rotated", labels: { company: "BetaStudio", role: "lead" } },
          }),
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  turnId: "t_rot",
                  item: {
                    type: "assistant_message",
                    text: `架构升级已发版上线并验证通过 ${formatBotRequestTag(reqId)}`,
                  },
                },
              ],
            }),
          },
        }),
      },
    } as unknown as PaseoApi;

    await turnAfter(
      {
        agent: {
          id: "lead_new_rotated",
          title: "项目负责人",
          cwd: projectCwd,
          background: false,
          labels: { company: "BetaStudio", role: "lead" },
        },
        turnId: "t_rot",
        outcome: { kind: "completed" },
      },
      { paseo: fakePaseo },
    );
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(outboundPayloads.length, 1);
    assert.equal(outboundPayloads[0].source.originChannel, "wechat");
    assert.equal(outboundPayloads[0].replyToExternalId, "wx_rotate_77");
    assert.ok(outboundPayloads[0].plainText.includes("架构升级已发版上线"));
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
