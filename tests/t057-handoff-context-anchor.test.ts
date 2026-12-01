import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  extractHandoffTopicAnchor,
  formatHandoffStatusNotice,
  ProactiveEngine,
} from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-057: extractHandoffTopicAnchor strips [引用：…] wrappers, skips generic placeholders, and formats concise 16-24 char topics", () => {
  const fromQuoted = extractHandoffTopicAnchor(
    "[引用：社区伴侣 09:22 方案A/B 拍板消息]\n为什么刚才这个方案选择没有触发审批？",
  );
  assert.equal(fromQuoted, "为什么刚才这个方案选择没有触发审批");
  assert.doesNotMatch(fromQuoted, /\[引用/);

  const fromLongQuoted = extractHandoffTopicAnchor(
    "[引用消息: 持仓监控词表对齐讨论] 帮我排查一下示例港股持仓变动这个需求到底有没有在社区伴侣修复上线",
  );
  assert.ok(fromLongQuoted.length >= 10 && fromLongQuoted.length <= 24, `Unexpected topic length: ${fromLongQuoted}`);
  assert.doesNotMatch(fromLongQuoted, /\[引用/);

  const skipsGeneric = extractHandoffTopicAnchor(
    "自动改派任务",
    "继续处理刚才的用户请求",
    "排查下游方案选择未触发审批",
  );
  assert.equal(skipsGeneric, "排查下游方案选择未触发审批");

  const collabNotice = formatHandoffStatusNotice({
    topic: "排查下游方案选择未触发审批",
    isMisroute: false,
    fromGroupName: "社区伴侣项目组",
    targetGroupName: "Paseo 管家工作室",
  });
  assert.equal(
    collabNotice,
    "关于「排查下游方案选择未触发审批」：已同步转交「Paseo 管家工作室」继续跟进，有结果马上同步你。",
  );
  assert.doesNotMatch(collabNotice, /走偏/);

  const misrouteNotice = formatHandoffStatusNotice({
    topic: "示例港股持仓变动",
    isMisroute: true,
    fromGroupName: "AlphaCommerce",
    targetGroupName: "社区伴侣项目组",
  });
  assert.equal(
    misrouteNotice,
    "关于「示例港股持仓变动」：刚才走偏到「AlphaCommerce」了，已自动改派给「社区伴侣项目组」继续查，有结果马上同步你。",
  );
});

test("T-057: end-to-end auto-reroute (with [引用：…] prompt) and normal cross-project collaboration handoff emit anchored & distinct bubbles", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t057-"));
  const homeDir = path.join(rootDir, "home");
  const projADir = path.join(rootDir, "alphacommerce");
  const projBDir = path.join(rootDir, "chat-companion-bot");
  const projCDir = path.join(rootDir, "paseo-bot-studio");
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(projADir, { recursive: true });
  await fs.mkdir(projBDir, { recursive: true });
  await fs.mkdir(projCDir, { recursive: true });

  const store = new BotStateStore(rootDir);
  const engine = new ProactiveEngine({ store, bridgeHeartbeatMs: 0 });
  const outboundTexts: string[] = [];

  // Spy on outbound channel bridge payloads without stripping prototype methods (e.g. stop())
  const bridgeRef = (engine as unknown as {
    bridge: { enqueueOutbound: (p: { text?: string }) => Promise<void> };
  }).bridge;
  const origEnqueueOutbound = bridgeRef.enqueueOutbound.bind(bridgeRef);
  bridgeRef.enqueueOutbound = async (payload: { text?: string }) => {
    if (payload?.text) outboundTexts.push(payload.text);
    return origEnqueueOutbound(payload);
  };

  const fakePaseo = {
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              id: "lead_a",
              workspaceId: "wks_a",
              cwd: projADir,
              title: "项目负责人",
              status: "idle",
              archivedAt: null,
              provider: "antigravity",
              model: "gemini-4-neon",
              labels: { company: "AlphaCommerce", dept: "lead", role: "lead", lifecycle: "core" },
            },
          },
          {
            agent: {
              id: "lead_b",
              workspaceId: "wks_b",
              cwd: projBDir,
              title: "项目负责人",
              status: "idle",
              archivedAt: null,
              provider: "antigravity",
              model: "gemini-4-neon",
              labels: { company: "社区伴侣项目组", dept: "lead", role: "lead", lifecycle: "core" },
            },
          },
          {
            agent: {
              id: "lead_c",
              workspaceId: "wks_c",
              cwd: projCDir,
              title: "项目负责人",
              status: "idle",
              archivedAt: null,
              provider: "antigravity",
              model: "gemini-4-neon",
              labels: { company: "Paseo 管家工作室", dept: "lead", role: "lead", lifecycle: "core" },
            },
          },
        ],
      }),
      ref: (id: string) => ({
        id,
        refresh: async () => ({
          agent: {
            id,
            status: "idle",
            archivedAt: null,
            cwd: id === "lead_a" ? projADir : id === "lead_b" ? projBDir : projCDir,
          },
        }),
        send: async () => {},
        archive: async () => {},
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          { id: "wks_a", title: "AlphaCommerce", projectRootPath: projADir, workspaceDirectory: projADir },
          { id: "wks_b", title: "社区伴侣项目组", projectRootPath: projBDir, workspaceDirectory: projBDir },
          { id: "wks_c", title: "Paseo 管家工作室", projectRootPath: projCDir, workspaceDirectory: projCDir },
        ],
      }),
    },
  };

  try {
    await engine.start(
      { addHook: () => () => {} } as never,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: homeDir,
            memoryFilePath: path.join(rootDir, "MEMORY.md"),
            webhookEnabled: false,
            desktopNotify: false,
          },
        }),
        subscribe: () => () => undefined,
      } as never,
    );
    engine.attachPaseo(fakePaseo as never);

    // Scenario 1: Plain-text misroute auto-reroute with [引用：…] originalPrompt
    engine.recordAgentOrigin("lead_a", {
      originChannel: "wechat",
      taskTitle: "AlphaCommerce",
      cwd: projADir,
      originalPrompt: "[引用：昨日群内讨论]\n示例港股持仓变动这个需求修复了吗",
      rerouteCount: 0,
      visitedCwds: [projADir],
    });
    const handledMisroute = await engine.handleTurnMisrouteSafetyNet({
      agentId: "lead_a",
      cwd: projADir,
      fromGroupName: "AlphaCommerce",
      latestReply: `本次请求被误路由到 AlphaCommerce，非本项目职责，请 Paseo Bot 改派至 ${projBDir} 核查。`,
      cleanedReply: `本次请求被误路由到 AlphaCommerce，非本项目职责，请 Paseo Bot 改派至 ${projBDir} 核查。`,
      outcomeKind: "completed",
      allowCwdFallback: true,
    });
    assert.equal(handledMisroute, true);
    const misrouteMsg = store.get().messages.at(-1)?.text ?? "";
    assert.match(misrouteMsg, /^关于「示例港股持仓变动.*」：刚才走偏到「AlphaCommerce」了，已自动改派给「社区伴侣项目组」继续查/);
    assert.doesNotMatch(misrouteMsg, /\[引用/);

    // Scenario 2: Normal cross-project collaboration handoff (NOT a misroute!)
    engine.recordAgentOrigin("lead_b", {
      originChannel: "wechat",
      taskTitle: "社区伴侣项目组",
      cwd: projBDir,
      originalPrompt: "[引用：09:22 方案A/B]\n为什么这次方案选择没触发审批？",
      rerouteCount: 0,
      visitedCwds: [projBDir],
    });
    const handoffRes = await engine.handoffToProjectLead({
      targetProject: projCDir,
      title: "排查下游方案选择未触发审批",
      findings: "只读排查确认根因位于 paseo-bot 对 Markdown 加粗格式的审批识别逻辑。",
      requestedAction: "请 Paseo 管家工作室修复 server/bridge.ts 审批识别并回归验证。",
      callerAgentId: "lead_b",
    });
    assert.equal(handoffRes.ok, true);

    const handledCollab = await engine.handleTurnMisrouteSafetyNet({
      agentId: "lead_b",
      cwd: projBDir,
      fromGroupName: "社区伴侣项目组",
      latestReply: "已完成只读排查，已将根因和修复建议同步转交 Paseo 管家工作室跟进。",
      cleanedReply: "已完成只读排查，已将根因和修复建议同步转交 Paseo 管家工作室跟进。",
      outcomeKind: "completed",
      allowCwdFallback: true,
    });
    assert.equal(handledCollab, true);
    const collabMsg = store.get().messages.at(-1)?.text ?? "";
    assert.equal(
      collabMsg,
      "关于「排查下游方案选择未触发审批」：已同步转交「Paseo 管家工作室」继续跟进，有结果马上同步你。",
    );
    assert.doesNotMatch(collabMsg, /走偏/);
  } finally {
    await engine.stop();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});
