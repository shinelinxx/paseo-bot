import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { KnownWorkspaceSchema, SendChatMessageInputSchema } from "../shared/contracts.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";

async function createMockProjectWithCard(rootDir: string, name: string, company: string) {
  const dir = path.join(rootDir, name);
  await fs.mkdir(path.join(dir, ".company"), { recursive: true });
  await fs.writeFile(
    path.join(dir, ".company", "agent-card.json"),
    JSON.stringify(
      {
        version: 1,
        company,
        summary: `${company} 专属工作区`,
        tags: [name, company],
        utterances: [`查看 ${company} 状态`],
        negativeTags: [],
      },
      null,
      2,
    ),
    "utf8",
  );
  return dir;
}

test("T-093: contracts accept pinnedProjectCwd/replyToMessageId and knownWorkspaces exposes friendly company name & hasCoordinator", async () => {
  const parsedInput = SendChatMessageInputSchema.parse({
    text: "帮我看看进度",
    pinnedProjectCwd: "/tmp/demo-project",
    replyToMessageId: "msg_orig_1",
  });
  assert.equal(parsedInput.pinnedProjectCwd, "/tmp/demo-project");
  assert.equal(parsedInput.replyToMessageId, "msg_orig_1");

  const parsedLegacyWs = KnownWorkspaceSchema.parse({ cwd: "/tmp/plain", label: "plain" });
  assert.equal(parsedLegacyWs.hasCoordinator, undefined);

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t093-ws-"));
  try {
    const homeDir = path.join(tmpRoot, "home");
    const plainDir = path.join(tmpRoot, "plain-repo");
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(plainDir, { recursive: true });
    const alphaDir = await createMockProjectWithCard(tmpRoot, "alpha-app", "阿尔法研发工作室");

    const store = new BotStateStore(tmpRoot);
    const engine = new ProactiveEngine({ store, bridgeHeartbeatMs: 0 });
    try {
      await engine.start(
      { addHook: () => () => undefined } as unknown as PluginServerContext,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: homeDir,
            memoryFilePath: path.join(tmpRoot, "MEMORY.md"),
            webhookEnabled: false,
            desktopNotify: false,
            channelBridgeEnabled: false,
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

      const mockPaseo = {
        workspaces: {
          list: async () => ({
            entries: [
              { id: "ws_alpha", projectRootPath: alphaDir, projectDisplayName: "alpha-app" },
              { id: "ws_plain", projectRootPath: plainDir, projectDisplayName: "plain-repo" },
            ],
          }),
        },
        agents: { list: async () => ({ entries: [] }) },
      } as unknown as PaseoApi;
    engine.attachPaseo(mockPaseo);
    await (engine as any).refreshWorkspaceDirsInBackground(false);

    const snapshot = await engine.getSnapshot();
    const alphaWs = snapshot.knownWorkspaces.find((w) => w.cwd.endsWith("alpha-app"));
    const plainWs = snapshot.knownWorkspaces.find((w) => w.cwd.endsWith("plain-repo"));
    assert.ok(alphaWs, "Alpha workspace should appear in knownWorkspaces");
    assert.equal(alphaWs.label, "阿尔法研发工作室");
    assert.equal(alphaWs.hasCoordinator, true);
    assert.ok(plainWs, "Plain workspace should appear in knownWorkspaces");
      assert.equal(plainWs.hasCoordinator, false);
    } finally {
      await engine.stop().catch(() => undefined);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("T-093: pinnedProjectCwd deterministically routes via L0 directly to target coordinator with pinned quote context", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t093-pin-"));
  try {
    const homeDir = path.join(tmpRoot, "home");
    await fs.mkdir(homeDir, { recursive: true });
    const betaDir = await createMockProjectWithCard(tmpRoot, "beta-proj", "贝塔项目组");

    const store = new BotStateStore(tmpRoot);
    const engine = new ProactiveEngine({ store, bridgeHeartbeatMs: 0 });
    try {
      await engine.start(
      { addHook: () => () => undefined } as unknown as PluginServerContext,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: homeDir,
            memoryFilePath: path.join(tmpRoot, "MEMORY.md"),
            webhookEnabled: false,
            desktopNotify: false,
            channelBridgeEnabled: false,
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

    // Seed a historical message to quote
    await store.mutate((draft) => {
      draft.messages.push({
        id: "msg_seed_quote",
        createdAt: new Date().toISOString(),
        role: "assistant",
        kind: "proactive",
        text: "历史基线版本 v1.2 已完成灰度观察。",
        images: [],
        links: [],
        quickActions: [],
        status: "done",
        unread: false,
      });
    });

    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
      const mockPaseo = {
        workspaces: {
          list: async () => ({
            entries: [{ id: "ws_beta", projectRootPath: betaDir, projectDisplayName: "beta-proj" }],
          }),
        },
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "agt_beta_lead",
                  title: "项目负责人",
                  cwd: betaDir,
                  workspaceId: "ws_beta",
                  status: "idle",
                  labels: { role: "lead", company: "贝塔项目组" },
                  provider: "antigravity",
                  model: "gemini-4-neon",
                },
              },
            ],
          }),
          ref: (id: string) => ({
            id,
            send: async (prompt: string) => {
              sentPrompts.push({ agentId: id, prompt });
            },
            refresh: async () => ({
              agent: {
                id,
                title: "项目负责人",
                cwd: betaDir,
                workspaceId: "ws_beta",
                status: "idle",
                labels: { role: "lead", company: "贝塔项目组" },
                provider: "antigravity",
                model: "gemini-4-neon",
              },
            }),
            current: () => ({ id, cwd: betaDir, workspaceId: "ws_beta" }),
          }),
        },
      } as unknown as PaseoApi;
    engine.attachPaseo(mockPaseo);

    // Casual short text without any project keyword MUST still go L0 directly to beta lead when pinned
    const res = await engine.sendChatMessage({
      text: "帮我看下这个",
      pinnedProjectCwd: betaDir,
      replyToMessageId: "msg_seed_quote",
    });

    assert.equal(res.tier, "L0");
    assert.equal(res.agentId, "agt_beta_lead");
    assert.equal(sentPrompts.length, 1);
    assert.equal(sentPrompts[0].agentId, "agt_beta_lead");
    assert.ok(sentPrompts[0].prompt.includes("历史基线版本 v1.2 已完成灰度观察"));
    assert.ok(sentPrompts[0].prompt.includes("[BOT-REQ:"));

      const savedUserMsg = store.get().messages.find((m) => m.id === res.userMessageId);
      assert.equal(savedUserMsg?.replyToMessageId, "msg_seed_quote");
    } finally {
      await engine.stop().catch(() => undefined);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("T-093: panel replyToMessageId routes quoted decision/approval callbacks accurately and acts as implicit project anchor", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t093-quote-"));
  try {
    const homeDir = path.join(tmpRoot, "home");
    await fs.mkdir(homeDir, { recursive: true });
    const gammaDir = await createMockProjectWithCard(tmpRoot, "gamma-proj", "伽马项目组");

    const store = new BotStateStore(tmpRoot);
    const engine = new ProactiveEngine({ store, bridgeHeartbeatMs: 0 });
    try {
      await engine.start(
      { addHook: () => () => undefined } as unknown as PluginServerContext,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: homeDir,
            memoryFilePath: path.join(tmpRoot, "MEMORY.md"),
            webhookEnabled: false,
            desktopNotify: false,
            channelBridgeEnabled: false,
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
      const mockPaseo = {
        workspaces: {
          list: async () => ({
            entries: [{ id: "ws_gamma", projectRootPath: gammaDir, projectDisplayName: "gamma-proj" }],
          }),
        },
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "agt_gamma_lead",
                  title: "项目负责人",
                  cwd: gammaDir,
                  workspaceId: "ws_gamma",
                  status: "idle",
                  labels: { role: "lead", company: "伽马项目组" },
                  provider: "antigravity",
                  model: "gemini-4-neon",
                },
              },
            ],
          }),
          ref: (id: string) => ({
            id,
            send: async (prompt: string) => {
              sentPrompts.push({ agentId: id, prompt });
            },
            refresh: async () => ({
              agent: {
                id,
                title: "项目负责人",
                cwd: gammaDir,
                workspaceId: "ws_gamma",
                status: "idle",
                labels: { role: "lead", company: "伽马项目组" },
                provider: "antigravity",
                model: "gemini-4-neon",
              },
            }),
            current: () => ({ id, cwd: gammaDir, workspaceId: "ws_gamma" }),
          }),
        },
      } as unknown as PaseoApi;
    engine.attachPaseo(mockPaseo);

    // 1. Register a pending decision callback for agt_gamma_lead and seed a decision bubble
    engine.bridge.registerDecisionCallback({
      id: "dec_gamma_1",
      kind: "decision",
      agentId: "agt_gamma_lead",
      taskTitle: "伽马项目组",
      originChannel: "paseo",
    });
    await store.mutate((draft) => {
      draft.messages.push({
        id: "msg_gamma_decision",
        createdAt: new Date().toISOString(),
        role: "assistant",
        kind: "proactive",
        text: "方案 A：直接上线；方案 B：灰度 10%。请拍板。",
        images: [],
        links: [],
        quickActions: [],
        status: "done",
        agentId: "agt_gamma_lead",
        workspaceId: "ws_gamma",
        unread: false,
      });
      draft.workers.push({
        id: "coord_gamma",
        agentId: "agt_gamma_lead",
        workspaceId: "ws_gamma",
        title: "伽马项目组",
        cwd: gammaDir,
        provider: "antigravity/gemini-4-neon",
        isolation: "local",
        status: "completed",
        goal: "历史任务",
        notifyChiefOnFinish: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    });

    // Free-form quoted reply targeting the decision bubble MUST dispatch directly to agt_gamma_lead
    const decRes = await engine.sendChatMessage({
      text: "按方案 A 上线，同时开启监控日志",
      replyToMessageId: "msg_gamma_decision",
    });
    assert.equal(decRes.tier, "L0");
    assert.equal(decRes.agentId, "agt_gamma_lead");
    assert.equal(sentPrompts.length, 1);
    assert.ok(sentPrompts[0].prompt.includes("按方案 A 上线，同时开启监控日志"));
    const savedDecUserMsg = store.get().messages.find((m) => m.id === decRes.userMessageId);
    assert.equal(savedDecUserMsg?.replyToMessageId, "msg_gamma_decision");

    // 2. Now callback is consumed; a subsequent short follow-up quoting the same gamma message
    // (without pinnedProjectCwd and without naming gamma) MUST use gammaDir as implicit project anchor!
    const followRes = await engine.sendChatMessage({
      text: "顺便帮我查下日志有没有报错",
      replyToMessageId: "msg_gamma_decision",
    });
    assert.equal(followRes.tier, "L0");
    assert.equal(followRes.agentId, "agt_gamma_lead");
    assert.equal(sentPrompts.length, 2);
      assert.equal(sentPrompts[1].agentId, "agt_gamma_lead");
    } finally {
      await engine.stop().catch(() => undefined);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
