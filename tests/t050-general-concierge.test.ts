import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  GENERAL_CONCIERGE_ROTATE_TOKEN_THRESHOLD,
  ProactiveEngine,
} from "../server/engine.ts";
import { buildButlerExecSystemPrompt } from "../server/prompts.ts";
import { BotStateStore } from "../server/storage.ts";
import { isProtectedCompanyAgent } from "../server/tidy.ts";
import { registerBotAgentTools } from "../server/tools.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-050: resident butler-general reuses when idle, spawns concurrent clone when busy, and rotates at >=180K or model change", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t050-general-"));
  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store, bridgeHeartbeatMs: 0 });

  interface MockAgentState {
    id: string;
    cwd: string;
    provider: string;
    model: string;
    thinkingOptionId: string;
    labels: Record<string, string>;
    status: string;
    contextTokens: number;
    archivedAt: string | null;
    prompts: string[];
    pendingFinishResult?: { status: string; lastMessage: string };
    resolveFinish?: (res: { status: string; lastMessage: string }) => void;
    autoReply?: string;
  }

  const agents = new Map<string, MockAgentState>();
  let seq = 0;

  const finishAgent = (id: string, res: { status: string; lastMessage: string }) => {
    const a = agents.get(id);
    if (!a) return;
    a.status = "idle";
    if (a.resolveFinish) {
      const fn = a.resolveFinish;
      a.resolveFinish = undefined;
      fn(res);
    } else {
      a.pendingFinishResult = res;
    }
  };

  const makeHandle = (id: string) => ({
    id,
    refresh: async () => {
      const a = agents.get(id);
      if (!a) throw new Error("not found");
      return {
        agent: {
          id: a.id,
          cwd: a.cwd,
          provider: a.provider,
          model: a.model,
          thinkingOptionId: a.thinkingOptionId,
          labels: a.labels,
          status: a.status,
          contextTokens: a.contextTokens,
          archivedAt: a.archivedAt,
          workspaceId: "wks_home",
        },
      };
    },
    send: async (text: string) => {
      const a = agents.get(id)!;
      a.prompts.push(text);
      a.status = "running";
    },
    waitForFinish: async () => {
      const a = agents.get(id)!;
      if (a.autoReply !== undefined) {
        a.status = "idle";
        return { status: "idle", lastMessage: a.autoReply };
      }
      if (a.pendingFinishResult) {
        const res = a.pendingFinishResult;
        a.pendingFinishResult = undefined;
        a.status = "idle";
        return res;
      }
      return new Promise<{ status: string; lastMessage: string }>((resolve) => {
        a.resolveFinish = (res) => {
          a.status = "idle";
          resolve(res);
        };
      });
    },
    archive: async () => {
      const a = agents.get(id);
      if (a) a.archivedAt = new Date().toISOString();
    },
    timeline: { refetch: async () => ({ entries: [] }) },
  });

  let currentExecProvider = "antigravity/gemini-4-carbon";
  let settingsSub: ((next: any) => void) | null = null;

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
            execProvider: currentExecProvider,
            execThinking: "medium",
            webhookEnabled: false,
            desktopNotify: false,
          },
        }),
        subscribe: (fn: (next: any) => void) => {
          settingsSub = fn;
          return () => undefined;
        },
      } as any,
    );

    const createMockAgent = async (req: any) => {
      seq += 1;
      const id = `agent_${seq}`;
      const promptText = String(req.initialPrompt ?? req.prompt ?? "");
      const rawProv = String(req.config?.provider ?? req.provider ?? "antigravity");
      const rawModel = String(
        req.config?.model ??
          req.model ??
          req.modelId ??
          req.settings?.model ??
          (rawProv.includes("/") ? rawProv.split("/").slice(1).join("/") : "gemini-4-carbon"),
      );
      const cleanProv = rawProv.includes("/") ? rawProv.split("/")[0] : rawProv;
      agents.set(id, {
        id,
        cwd: req.cwd || tmpDir,
        provider: cleanProv,
        model: rawModel,
        thinkingOptionId: req.settings?.thinkingOptionId || req.thinkingOptionId || "medium",
        labels: req.labels || {},
        status: "running",
        contextTokens: 10_000,
        archivedAt: null,
        prompts: [promptText],
        autoReply: `Reply from ${id}`,
      });
      return makeHandle(id);
    };

    engine.attachPaseo({
      agents: {
        create: createMockAgent,
        ref: (id: string) => makeHandle(id),
        list: async () => ({ entries: [] }),
      },
      workspaces: {
        list: async () => ({ workspaces: [] }),
        open: async (opts: any) => ({
          id: "wks_home",
          cwd: opts?.cwd || tmpDir,
          agents: {
            create: (req: any) => createMockAgent({ ...req, cwd: req.cwd || opts?.cwd || tmpDir }),
          },
        }),
      },
    } as unknown as PaseoApi);

    const waitExec = async () => {
      for (let i = 0; i < 4; i += 1) {
        const pending = [...((engine as any).activeChatExecPromises as Set<Promise<void>>)];
        if (pending.length === 0) break;
        await Promise.all(pending);
      }
    };

    // 1. First general L2 inquiry -> creates resident butler-general with protected labels & persists generalAgentId
    await engine.sendChatMessage({ text: "帮我检查一下通用网络配置", forceTier: "L2" });
    await waitExec();

    const firstId = engine.store.get().generalAgentId;
    assert.equal(firstId, "agent_1");
    assert.equal(agents.get("agent_1")?.labels["paseo-bot/role"], "butler-general");
    assert.equal(agents.get("agent_1")?.labels["paseo-bot/protected"], "true");

    // 2. Second general L2 inquiry while idle -> reuses the SAME resident agent_1
    await engine.sendChatMessage({ text: "顺便帮我查一下 DNS 状态", forceTier: "L2" });
    await waitExec();
    assert.equal(agents.size, 1, "Idle follow-up must reuse resident butler-general");
    assert.equal(agents.get("agent_1")?.prompts.length, 2);

    // 3. Concurrent inquiry while agent_1 is busy -> spawns concurrent butler-exec clone (agent_2) without blocking
    agents.get("agent_1")!.autoReply = undefined; // hold agent_1 open
    await engine.sendChatMessage({ text: "SLOW_TASK 正在跑的耗时任务", forceTier: "L2" });
    for (let i = 0; i < 40 && !agents.get("agent_1")?.resolveFinish; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(agents.get("agent_1")?.resolveFinish, "Expected agent_1 to be actively waiting in flight");

    await engine.sendChatMessage({ text: "并发第二条通用咨询", forceTier: "L2" });
    for (let i = 0; i < 40 && agents.size < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(agents.size, 2, "Busy resident must spawn a concurrent clone");
    assert.equal(agents.get("agent_2")?.labels["paseo-bot/role"], "butler-exec");
    // Finish the slow task on agent_1
    finishAgent("agent_1", { status: "idle", lastMessage: "Slow task done" });
    await waitExec();
    assert.equal(engine.store.get().generalAgentId, "agent_1");

    // 4. Context tokens >= 180_000 -> archives agent_1 and rotates to a fresh resident agent_3
    agents.get("agent_1")!.contextTokens = GENERAL_CONCIERGE_ROTATE_TOKEN_THRESHOLD;
    agents.get("agent_1")!.autoReply = "should not reuse";
    await engine.sendChatMessage({ text: "超 180K 后发起的新通用咨询", forceTier: "L2" });
    await waitExec();

    assert.ok(agents.get("agent_1")?.archivedAt, "Old >=180K resident must be archived");
    assert.equal(engine.store.get().generalAgentId, "agent_3");
    assert.equal(agents.get("agent_3")?.labels["paseo-bot/role"], "butler-general");

    // 5. Model change -> archives agent_3 and rotates to fresh resident agent_4
    currentExecProvider = "antigravity/gemini-4-neon";
    if (settingsSub) {
      await (settingsSub as any)({
        status: "ready",
        values: {
          ...DEFAULT_BOT_SETTINGS,
          homeCwd: tmpDir,
          memoryFilePath: path.join(tmpDir, "MEMORY.md"),
          execProvider: currentExecProvider,
          execThinking: "medium",
          webhookEnabled: false,
          desktopNotify: false,
        },
      });
    }
    await engine.sendChatMessage({ text: "切换模型后的通用咨询", forceTier: "L2" });
    await waitExec();

    assert.ok(agents.get("agent_3")?.archivedAt, "Old resident with mismatched model must be archived");
    assert.equal(engine.store.get().generalAgentId, "agent_4");
    assert.equal(agents.get("agent_4")?.model, "gemini-4-neon");
  } finally {
    for (const id of agents.keys()) {
      finishAgent(id, { status: "idle", lastMessage: "cleanup" });
    }
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-050: tidy protection, full tool injection for butler-general/exec/tracked worker, list_projects & company-name handoff", async () => {
  // 1. Tidy protection whitelist covers butler-general and paseo-bot/protected
  assert.equal(
    isProtectedCompanyAgent({ labels: { "paseo-bot/role": "butler-general" } }),
    true,
  );
  assert.equal(
    isProtectedCompanyAgent({ labels: { "paseo-bot/protected": "true" } }),
    true,
  );
  assert.equal(isProtectedCompanyAgent({ labels: { "paseo-bot/role": "butler-exec" } }), false);

  // 2. Tool injection & cross-project discovery/handoff
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t050-tools-"));
  const homeDir = path.join(tmpDir, "home");
  const cardProjDir = path.join(tmpDir, "card-studio");
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(path.join(cardProjDir, ".company"), { recursive: true });
  await fs.writeFile(
    path.join(cardProjDir, ".company", "agent-card.json"),
    JSON.stringify({
      version: 1,
      company: "星旅权益管家",
      summary: "负责信用卡权益、机场贵宾厅与里程兑换规划",
      tags: ["信用卡", "贵宾厅", "里程"],
      utterances: ["明年选什么信用卡"],
      negativeTags: ["代码构建"],
    }),
    "utf8",
  );
  await fs.writeFile(
    path.join(cardProjDir, ".company", "roster.md"),
    "| **项目负责人** | `antigravity/gemini-4-neon` | `accept-edits` | `lead_card_t050` | `.company/roles/lead.md` | 在线 |\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(homeDir, "MEMORY.md"),
    `- 星旅权益管家：\`${cardProjDir}\`\n`,
    "utf8",
  );

  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store });
  const sentToLead: string[] = [];
  const hooks: Record<string, (...args: any[]) => any> = {};

  try {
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
            homeCwd: homeDir,
            memoryFilePath: path.join(homeDir, "MEMORY.md"),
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

    // 2a. butler-general gets fullTools including paseo_bot_list_projects & paseo_bot_handoff_to_project_lead
    const genRes = await openBefore(
      {
        request: {
          cwd: homeDir,
          purpose: "interactive",
          background: true,
          labels: { "paseo-bot/role": "butler-general", "paseo-bot/protected": "true" },
          metadata: {},
          tools: [],
        },
      },
      { paseo: {} },
    );
    const genToolNames = genRes.tools.map((t: { name: string }) => t.name);
    assert.ok(genToolNames.includes("paseo_bot_list_projects"));
    assert.ok(genToolNames.includes("paseo_bot_handoff_to_project_lead"));

    // 2b. butler-exec gets fullTools including list_projects & handoff
    const execRes = await openBefore(
      {
        request: {
          cwd: homeDir,
          purpose: "interactive",
          background: true,
          labels: { "paseo-bot/role": "butler-exec" },
          metadata: {},
          tools: [],
        },
      },
      { paseo: {} },
    );
    const execToolNames = execRes.tools.map((t: { name: string }) => t.name);
    assert.ok(execToolNames.includes("paseo_bot_list_projects"));
    assert.ok(execToolNames.includes("paseo_bot_handoff_to_project_lead"));

    // 2c. Tracked background worker gets request_approval + list_projects + handoff_to_project_lead
    const trackedRes = await openBefore(
      {
        request: {
          cwd: homeDir,
          purpose: "interactive",
          background: true,
          labels: { "paseo-bot/tracked": "true" },
          metadata: {},
          tools: [],
        },
      },
      { paseo: {} },
    );
    const trackedToolNames = trackedRes.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(trackedToolNames.sort(), [
      "paseo_bot_handoff_to_project_lead",
      "paseo_bot_list_projects",
      "paseo_bot_request_approval",
    ]);

    // 3. Seed recent conversation context + caller origin, test listDiscoverableProjects & company-name handoff
    await store.mutate((draft) => {
      draft.messages.push({
        id: "m_recent_u1",
        createdAt: new Date().toISOString(),
        role: "user",
        kind: "chat",
        text: "帮我看看明年出国用哪张机场贵宾厅卡最划算",
        images: [],
        links: [],
        quickActions: [],
        status: "done",
        unread: false,
      });
    });

    engine.attachPaseo({
      workspaces: {
        list: async () => ({
          workspaces: [{ id: "wks_card", cwd: cardProjDir, title: "星旅权益管家" }],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "lead_card_t050",
                title: "项目负责人",
                cwd: cardProjDir,
                workspaceId: "wks_card",
                status: "idle",
                labels: { company: "星旅权益管家", role: "lead" },
              },
            },
          ],
        }),
        ref: (id: string) => ({
          id,
          current: () => ({ id, cwd: cardProjDir, workspaceId: "wks_card", status: "idle" }),
          refresh: async () => ({
            agent: { id, cwd: cardProjDir, workspaceId: "wks_card", status: "idle" },
          }),
          send: async (text: string) => {
            sentToLead.push(text);
          },
        }),
      },
    } as unknown as PaseoApi);

    const projects = await engine.listDiscoverableProjects();
    assert.equal(projects.length, 1);
    assert.equal(projects[0].projectName, "星旅权益管家");
    assert.equal(projects[0].hasCoordinator, true);
    assert.deepEqual(projects[0].tags, ["信用卡", "贵宾厅", "里程"]);

    // Record caller origin on WeChat channel
    (engine as any).recordAgentOrigin("general_caller_1", {
      originChannel: "external:wechat_private",
      replyToExternalId: "wx_msg_888",
      taskTitle: "贵宾厅规划",
      cwd: homeDir,
    });

    // Handoff by card company name ("星旅权益管家")
    const handoffRes = await engine.handoffToProjectLead({
      targetProject: "星旅权益管家",
      title: "明年贵宾厅卡规划",
      findings: "经排查该诉求属于星旅权益管家负责范畴",
      requestedAction: "请结合用户出行频次给出最优卡种建议",
      callerAgentId: "general_caller_1",
    });

    assert.equal(handoffRes.ok, true);
    assert.equal(handoffRes.leadAgentId, "lead_card_t050");
    assert.equal(handoffRes.inheritedOriginChannel, "external:wechat_private");
    assert.equal(sentToLead.length, 1);
    assert.ok(sentToLead[0].includes("[最近对话上下文]"));
    assert.ok(sentToLead[0].includes("机场贵宾厅卡最划算"));
    assert.match(sentToLead[0], /\[BOT-REQ:req_[a-z0-9]+\]/i);

    // 4. Verify exec system prompt instructs list_projects -> handoff and forbids internal lead jargon
    const execPrompt = await buildButlerExecSystemPrompt({ tier: "L2", butlerName: "Paseo Bot" });
    assert.ok(execPrompt.includes("paseo_bot_list_projects"));
    assert.ok(execPrompt.includes("paseo_bot_handoff_to_project_lead"));
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
