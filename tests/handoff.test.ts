import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProactiveEngine, resolveFriendlyProjectGroupName } from "../server/engine.ts";
import { buildButlerExecSystemPrompt, buildButlerL1SystemPrompt } from "../server/prompts.ts";
import { BotStateStore } from "../server/storage.ts";

test("T-027 ADR-010: buildButlerExecSystemPrompt embeds cross-project read-only & handoff guardrail", async () => {
  const l2Prompt = await buildButlerExecSystemPrompt({
    tier: "L2",
    butlerName: "Paseo Bot",
    userName: "Owner",
  });
  assert.match(l2Prompt, /ADR-010/);
  assert.match(l2Prompt, /paseo_bot_handoff_to_project_lead/);
  assert.match(l2Prompt, /严禁越权直接编辑/);

  const l3Prompt = await buildButlerExecSystemPrompt({
    tier: "L3",
    butlerName: "Paseo Bot",
    userName: "Owner",
  });
  assert.match(l3Prompt, /paseo_bot_handoff_to_project_lead/);
});

test("T-027 ADR-010: handoffToProjectLead locates target project Lead by repo name/labels, inherits originChannel, and injects callback contract", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-handoff-"));
  const targetRepoDir = path.join(rootDir, "target-demo-app");
  await fs.mkdir(targetRepoDir, { recursive: true });

  const store = new BotStateStore(rootDir);
  const engine = new ProactiveEngine({ store });

  const sentMessages: Array<{ agentId: string; text: string }> = [];
  const fakeAgents = [
    {
      agent: {
        id: "agt_target_worker_1",
        title: "后端工程师",
        cwd: targetRepoDir,
        workspaceId: "ws_target_1",
        status: "idle",
        background: false,
        updatedAt: new Date(Date.now() - 10_000).toISOString(),
        labels: { company: "demo-co", role: "engineer" },
      },
    },
    {
      agent: {
        id: "agt_target_lead_1",
        title: "Demo Studio 大老板",
        cwd: targetRepoDir,
        workspaceId: "ws_target_1",
        status: "idle",
        background: false,
        updatedAt: new Date(Date.now() - 20_000).toISOString(),
        labels: { company: "demo-co", role: "lead", isLead: "true" },
      },
    },
  ];

  engine.attachPaseo({
    agents: {
      async list() {
        return { entries: fakeAgents };
      },
      ref(id: string) {
        return {
          id,
          async refresh() {
            const found = fakeAgents.find((e) => e.agent.id === id);
            return found ? { agent: found.agent } : null;
          },
          async send(text: string) {
            sentMessages.push({ agentId: id, text });
          },
        };
      },
    },
    workspaces: {
      async list() {
        return {
          entries: [
            {
              id: "ws_target_1",
              title: "target-demo-app",
              projectDisplayName: "target-demo-app",
              projectRootPath: targetRepoDir,
              workspaceDirectory: targetRepoDir,
            },
          ],
        };
      },
    },
  } as unknown as Parameters<ProactiveEngine["attachPaseo"]>[0]);

  // Caller L2 agent came from an external channel
  engine.recordAgentOrigin("agt_l2_caller", {
    originChannel: "external:im_private",
    replyToExternalId: "ext_req_99",
    taskTitle: "排查外部接口超时",
  });

  // Hand off by repository name -> must resolve to agt_target_lead_1 (role=lead), NOT the engineer!
  const res = await engine.handoffToProjectLead({
    targetProject: "target-demo-app",
    title: "修复健康检查超时",
    findings: "只读排查日志发现 /health 缺少连接池超时保护。",
    requestedAction: "请在目标仓库补充 3s 超时控制并跑通单测。",
    callerAgentId: "agt_l2_caller",
  });

  assert.equal(res.ok, true);
  assert.equal(res.leadAgentId, "agt_target_lead_1");
  assert.equal(res.matchSource, "lead_label");
  assert.equal(res.inheritedOriginChannel, "external:im_private");
  // T-032 supplement: user-facing handoff message MUST name the project group, NEVER "大老板"/"老板总控"
  assert.ok(!res.message.includes("大老板"), `unexpected jargon in: ${res.message}`);
  assert.ok(!res.message.includes("老板总控"), `unexpected jargon in: ${res.message}`);
  assert.ok(res.message.includes("demo-co项目组"), `missing project group in: ${res.message}`);

  // Origin channel & external reply ID inherited cleanly
  const inherited = engine.getAgentOrigin("agt_target_lead_1");
  assert.equal(inherited?.originChannel, "external:im_private");
  assert.equal(inherited?.replyToExternalId, "ext_req_99");

  // Prompt sent to Lead contains findings, requested action, and DECISION_CALLBACK_CONTRACT
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].agentId, "agt_target_lead_1");
  assert.match(sentMessages[0].text, /跨项目动态转交/);
  assert.match(sentMessages[0].text, /只读排查日志发现/);
  assert.match(sentMessages[0].text, /决策回调契约/);

  // Tracked as pending coordinator report so milestone sync flows back automatically
  const tracked = store.get().workers.find((w) => w.agentId === "agt_target_lead_1");
  assert.ok(tracked);
  assert.equal(tracked.pendingCoordinatorReport, true);

  // Unknown project fails safely without modifying anything
  const missingRes = await engine.handoffToProjectLead({
    targetProject: "non-existent-repo-xyz",
    title: "测试",
    findings: "无",
    requestedAction: "无",
  });
  assert.equal(missingRes.ok, false);
  assert.match(missingRes.message, /未在活跃工作区中找到/);

  await engine.stop();
});

test("T-032 supplement: resolveFriendlyProjectGroupName and prompts eliminate internal '大老板' jargon", async () => {
  assert.equal(
    resolveFriendlyProjectGroupName({
      companyName: "Paseo 管家工作室",
      fallbackTitle: "大老板",
    }),
    "Paseo 管家工作室",
  );
  assert.equal(
    resolveFriendlyProjectGroupName({
      workspaceTitle: "社区伴侣 · ChatCompanion",
      fallbackTitle: "大老板",
    }),
    "社区伴侣项目组",
  );
  assert.equal(
    resolveFriendlyProjectGroupName({
      cwd: "/home/demo/Documents/paseo-bot",
      fallbackTitle: "老板总控",
    }),
    "paseo-bot项目组",
  );
  assert.equal(
    resolveFriendlyProjectGroupName({
      fallbackTitle: "大老板",
    }),
    "对应项目组",
  );

  const l1Prompt = await buildButlerL1SystemPrompt({
    butlerName: "Paseo Bot",
    userName: "Owner",
  });
  const l2Prompt = await buildButlerExecSystemPrompt({
    tier: "L2",
    butlerName: "Paseo Bot",
    userName: "Owner",
  });
  assert.match(l1Prompt, /严禁使用「大老板」/);
  assert.match(l2Prompt, /严禁使用「大老板」/);
});
