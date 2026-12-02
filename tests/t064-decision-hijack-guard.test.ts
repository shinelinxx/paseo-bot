import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ChannelBridgeController,
  extractBridgeSettingsSlice,
  humanizeTaskTitle,
  isExplicitShortDecisionDirective,
  sanitizeBalancedDisplayTitle,
  sanitizeDisplayTargetName,
} from "../server/bridge.ts";
import {
  ProactiveEngine,
  isEligibleForImplicitDecisionCallback,
} from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { registerBotAgentTools } from "../server/tools.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-064: only formal AI Company Lead sessions may mount implicit text decision callbacks", () => {
  // Formal AI Company Lead (untracked or coordinator-tracked) -> allowed
  assert.equal(
    isEligibleForImplicitDecisionCallback({
      isCompanyLeadAgent: true,
      agentLabels: { company: "Demo Studio", role: "lead", dept: "lead" },
      workerId: "coord_abc123",
    }),
    true,
  );
  assert.equal(
    isEligibleForImplicitDecisionCallback({
      isCompanyLeadAgent: true,
      agentLabels: { company: "Demo Studio", role: "coordinator" },
    }),
    true,
  );

  // Ad-hoc non-company tasks & internal bot roles -> strictly forbidden
  assert.equal(
    isEligibleForImplicitDecisionCallback({
      isCompanyLeadAgent: false,
      agentLabels: { "paseo-bot/role": "butler-exec" },
      workerId: "exec_msg_1",
    }),
    false,
  );
  assert.equal(
    isEligibleForImplicitDecisionCallback({
      isCompanyLeadAgent: false,
      agentLabels: { "paseo-bot/role": "butler-general" },
      workerId: "exec_msg_2",
    }),
    false,
  );
  assert.equal(
    isEligibleForImplicitDecisionCallback({
      isCompanyLeadAgent: false,
      agentLabels: {},
      workerId: "wish_123",
    }),
    false,
  );
  assert.equal(
    isEligibleForImplicitDecisionCallback({
      isCompanyLeadAgent: false,
      agentLabels: {},
      workerId: "wrk_456",
    }),
    false,
  );
  assert.equal(
    isEligibleForImplicitDecisionCallback({
      isCompanyLeadAgent: true,
      agentLabels: { "paseo-bot/role": "worker" },
      workerId: "wrk_789",
    }),
    false,
  );
});

test("T-064: findDecisionCallback with exactReplyMatchOnly never falls through to unrelated callbacks", () => {
  const bridge = new ChannelBridgeController({
    getSettings: () => extractBridgeSettingsSlice(DEFAULT_BOT_SETTINGS),
  });
  const cb = bridge.registerDecisionCallback({
    id: "dec_demo_1",
    kind: "decision",
    agentId: "agent_lead_1",
    taskTitle: "示例项目组",
    originChannel: "webhook",
    replyToExternalId: "ext_msg_decision_1",
  });

  // Unrelated quoted message ID must return null when exactReplyMatchOnly is true
  const unrelated = bridge.findDecisionCallback({
    replyToExternalId: "ext_msg_other_999",
    exactReplyMatchOnly: true,
  });
  assert.equal(unrelated, null);

  // Exact match still succeeds
  const exact = bridge.findDecisionCallback({
    replyToExternalId: "ext_msg_decision_1",
    exactReplyMatchOnly: true,
  });
  assert.equal(exact?.id, cb.id);
});

test("T-064: isExplicitShortDecisionDirective accepts controlled short directives and rejects questions/long text", () => {
  for (const ok of ["确认", "同意", "批准", "按推荐", "按推荐来", "就按推荐", "同意执行", "确认继续"]) {
    assert.equal(isExplicitShortDecisionDirective(ok), true, `Expected true for: ${ok}`);
  }
  for (const no of [
    "好",
    "嗯",
    "ok",
    "基础数据你可以区分群里的成员属性吗？如果可以区分，帮我打好标记。",
    "确认一下这个功能是不是支持导出？",
    "顺便问一下昨天的任务完成了没有，帮我看看日志",
  ]) {
    assert.equal(isExplicitShortDecisionDirective(no), false, `Expected false for: ${no}`);
  }
});

test("T-064: new long question (even with unrelated replyToExternalId) is NEVER hijacked by pending decision callback", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t064-hijack-"));
  const store = new BotStateStore(dir);
  const engine = new ProactiveEngine({ store });
  const sentToAgents: Array<{ agentId: string; text: string }> = [];

  const fakePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          async send(text: string) {
            sentToAgents.push({ agentId, text });
          },
        };
      },
    },
    workspaces: {
      list: async () => [],
    },
  };

  try {
    engine.attachPaseo(fakePaseo as never);
    const projectDir = path.join(dir, "demo-studio");
    await fs.mkdir(path.join(projectDir, ".company"), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, ".company", "agent-card.json"),
      JSON.stringify({
        company: "示例研发工作室 · Demo Studio",
        summary: "示例项目组",
        tags: ["demo"],
      }),
      "utf8",
    );
    await store.mutate((draft) => {
      draft.workers.push({
        id: "coord_demo_1",
        agentId: "agent_lead_demo",
        title: "示例研发工作室",
        cwd: projectDir,
        provider: "demo/model",
        isolation: "local",
        status: "permission",
        goal: "待拍板方案",
        notifyChiefOnFinish: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    });

    const cb = engine.bridge.registerDecisionCallback({
      id: "dec_hijack_1",
      kind: "decision",
      agentId: "agent_lead_demo",
      taskTitle: "用户指定要查「Sample Streaming",
      originChannel: "webhook",
      replyToExternalId: "ext_decision_anchor",
    });

    // 1. New long question without quote or code -> MUST NOT hijack
    const res1 = await engine.tryDispatchDecisionCallbackReply(
      "基础数据你可以区分群里的成员属性吗。如果可以区分，要帮我打好标记。比如测试群的某账号是目标分类",
      {
        originChannel: "webhook",
        butlerName: "Paseo Bot",
        emitOutbound: false,
      },
    );
    assert.equal(res1, null);
    assert.equal(sentToAgents.length, 0);

    // 2. New long question quoting an UNRELATED message -> MUST NOT hijack
    const res2 = await engine.tryDispatchDecisionCallbackReply(
      "基础数据你可以区分群里的成员属性吗。如果可以区分，要帮我打好标记。",
      {
        originChannel: "webhook",
        replyToExternalId: "ext_unrelated_msg_42",
        butlerName: "Paseo Bot",
        emitOutbound: false,
      },
    );
    assert.equal(res2, null);
    assert.equal(sentToAgents.length, 0);

    // 3. Controlled short explicit directive ("按推荐") -> forwards cleanly with resolved project group name & balanced quotes
    const res3 = await engine.tryDispatchDecisionCallbackReply("按推荐", {
      originChannel: "webhook",
      butlerName: "Paseo Bot",
      emitOutbound: false,
    });
    assert.ok(res3, "Explicit short directive should forward to pending decision callback");
    assert.equal(sentToAgents.length, 1);
    assert.equal(sentToAgents[0].agentId, "agent_lead_demo");
    assert.match(res3.replyText, /转达给「示例研发工作室」继续执行/);
    assert.ok(!res3.replyText.includes("用户指定要查"), "Truncated prompt must never leak as target name");

    // 4. Exact quoted reply to a pending decision still forwards custom instruction
    engine.bridge.registerDecisionCallback({
      id: "dec_hijack_2",
      kind: "decision",
      agentId: "agent_lead_demo",
      taskTitle: "示例研发工作室",
      originChannel: "webhook",
      replyToExternalId: "ext_decision_anchor_2",
    });
    const res4 = await engine.tryDispatchDecisionCallbackReply("按方案 A 做，但把超时改成 30 秒", {
      originChannel: "webhook",
      replyToExternalId: "ext_decision_anchor_2",
      butlerName: "Paseo Bot",
      emitOutbound: false,
    });
    assert.ok(res4, "Exact quoted reply to decision message must still forward");
    assert.equal(sentToAgents.length, 2);

    // 5. Sentinel safety redline: bare "确认" without 4-digit code NEVER bypasses kind="approval"
    engine.bridge.registerDecisionCallback({
      id: "apr_cb_1",
      kind: "approval",
      approvalId: "apr_1",
      agentId: "agent_lead_demo",
      taskTitle: "示例研发工作室",
      originChannel: "webhook",
    });
    const res5 = await engine.tryDispatchDecisionCallbackReply("确认", {
      originChannel: "webhook",
      butlerName: "Paseo Bot",
      emitOutbound: false,
    });
    assert.equal(res5, null, "Bare 确认 without 4-digit code must never approve Sentinel approval");
    assert.ok(cb.code.length === 4);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("T-064: humanizeTaskTitle and sanitizeDisplayTargetName strip unbalanced brackets/quotes", () => {
  const truncated = humanizeTaskTitle(
    "用户指定要查「Sample Streaming Stick 4K」（结合上一轮消息）并确认库存状态",
    24,
  );
  const openCount = (truncated.match(/「/gu) ?? []).length;
  const closeCount = (truncated.match(/」/gu) ?? []).length;
  assert.equal(openCount, closeCount, `Unbalanced 「」 in humanized title: ${truncated}`);

  assert.equal(
    sanitizeBalancedDisplayTitle("用户指定要查「Sample Streaming"),
    "用户指定要查 Sample Streaming",
  );
  assert.equal(
    sanitizeDisplayTargetName("用户指定要查「Sample Streaming"),
    "用户指定要查 Sample Streaming",
  );
  assert.equal(
    sanitizeDisplayTargetName("「」"),
    "对应项目组",
  );
});

test("T-064: butler-general reliably receives list_projects + handoff_to_project_lead first (even by generalAgentId fallback)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t064-tools-"));
  const store = new BotStateStore(dir);
  const engine = new ProactiveEngine({ store });

  let openBeforeHandler:
    | ((event: { request: Record<string, unknown> }, ctx: { paseo: unknown }) => Promise<Record<string, unknown> | undefined>)
    | undefined;

  const fakeServer = {
    addHook(name: string, fn: typeof openBeforeHandler) {
      if (name === "agent.open.before") {
        openBeforeHandler = fn;
      }
      return () => {};
    },
  };

  try {
    await engine.start(
      fakeServer as never,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: dir,
            memoryFilePath: path.join(dir, "MEMORY.md"),
            injectToolsGlobally: false,
            webhookEnabled: false,
            desktopNotify: false,
          },
        }),
        subscribe: () => () => undefined,
      } as never,
    );

    registerBotAgentTools(fakeServer as never, engine);
    assert.ok(openBeforeHandler);

    // 1. Standard butler-general role label -> receives prioritized handoff/discovery tools at front
    const res1 = await openBeforeHandler(
      {
        request: {
          purpose: "chat",
          background: true,
          cwd: dir,
          labels: { "paseo-bot/role": "butler-general", "paseo-bot/tier": "L2" },
          tools: [],
          appendSystemPrompt: [],
        },
      },
      { paseo: {} },
    );
    assert.ok(res1);
    const names1 = ((res1.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    assert.equal(names1[0], "paseo_bot_list_projects");
    assert.equal(names1[1], "paseo_bot_handoff_to_project_lead");
    assert.equal(names1[2], "paseo_bot_request_approval");
    assert.ok(names1.length <= 8, `butler-general tool list should stay compact, got ${names1.length}`);

    // 2. Fallback identification via persisted `generalAgentId` when labels are missing on reopen
    await store.mutate((draft) => {
      draft.generalAgentId = "agent_general_persisted_1";
    });
    const res2 = await openBeforeHandler(
      {
        request: {
          agentId: "agent_general_persisted_1",
          purpose: "chat",
          background: true,
          cwd: dir,
          labels: {},
          tools: [{ name: "paseo_bot_list_projects" }],
          appendSystemPrompt: [],
        },
      },
      { paseo: {} },
    );
    assert.ok(res2);
    const names2 = ((res2.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    assert.equal(
      names2.filter((n) => n === "paseo_bot_list_projects").length,
      1,
      "Must deduplicate already-present tools",
    );
    assert.ok(names2.includes("paseo_bot_handoff_to_project_lead"));
    assert.ok(names2.includes("paseo_bot_request_approval"));
  } finally {
    engine.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
