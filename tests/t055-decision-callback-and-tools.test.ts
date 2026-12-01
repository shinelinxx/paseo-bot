import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { detectPendingDecisionFromReply } from "../server/bridge.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { registerBotAgentTools } from "../server/tools.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-055: detectPendingDecisionFromReply captures A/B decision even when conditional default branch says 无需额外操作/无需回复", () => {
  const chatcompanionReply = [
    "关于持仓监控词表跨司同步，请您看是否需要升级：",
    "- 方案 A（推荐）：建立本机共享词表真源 `~/.paseo/shared/profit-monitor-keywords.json`，双方按 mtime 热读取。",
    "- 方案 B：维持现状，各自独立维护 19 词词表。",
    "",
    "请直接回复「方案 A」启动改造；若按现状执行方案 B 则本项已闭环，无需额外操作。",
  ].join("\n");

  assert.equal(detectPendingDecisionFromReply(chatcompanionReply), true);

  const conditionalNoReplyVariant = [
    "我们评估了两种部署路径：",
    "1. 方案 A（推荐）：启用共享 JSON 真源并自动热加载。",
    "2. 方案 B：继续手动同步配置。",
    "麻烦老板选一下方案；如果选方案 B 维持现状则无需回复。",
  ].join("\n");

  assert.equal(detectPendingDecisionFromReply(conditionalNoReplyVariant), true);
});

test("T-055: detectPendingDecisionFromReply keeps 0 false positives on pure governance memos with 无需回复/无需额外操作", () => {
  const pureGovernanceMemos = [
    "已记入 ADR-018（微信私聊与群聊持仓词表跨司强制对齐），本条仅作同步，无需回复。",
    "本次改造已完成交付并热重载生效，当前无待办，无需额外操作。",
    "规范已更新：未来若遇到方案 A / 方案 B 需要老板拍板的场景，推送须保留完整选项。本条仅供知悉，无需回复。",
    "已完成全量回归测试（123/123 全绿），无需老板确认，直接归档。",
  ];

  for (const memo of pureGovernanceMemos) {
    assert.equal(
      detectPendingDecisionFromReply(memo),
      false,
      `Pure governance memo must NOT trigger pending decision: ${memo}`,
    );
  }
});

test("T-055: AI Company Leads (butler-lead & ChatCompanion) receive paseo_bot_request_approval + list_projects + handoff_to_project_lead in agent.open.before", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t055-tools-"));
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
    assert.ok(openBeforeHandler, "agent.open.before hook must be registered");

    const leads = [
      {
        name: "butler-lead",
        title: "项目负责人",
        cwd: "/home/demo/Documents/paseo/paseo-bot",
        labels: {
          company: "Paseo 管家工作室 · PaseoBot Studio",
          dept: "butler-lead",
          role: "lead",
          lifecycle: "core",
        },
      },
      {
        name: "ChatCompanion Lead",
        title: "项目负责人",
        cwd: "/home/demo/Documents/chat-companion-bot",
        labels: {
          company: "旧社区机器人工作室 · LegacyChat",
          dept: "lead",
          role: "lead",
          lifecycle: "core",
        },
      },
    ];

    for (const lead of leads) {
      const res = await openBeforeHandler!(
        {
          request: {
            purpose: "chat",
            background: false,
            cwd: lead.cwd,
            title: lead.title,
            labels: lead.labels,
            tools: [],
            appendSystemPrompt: [],
            metadata: {},
          },
        },
        { paseo: undefined },
      );

      assert.ok(res, `Expected hook result for ${lead.name}`);
      const toolNames = ((res.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
      assert.ok(
        toolNames.includes("paseo_bot_request_approval"),
        `${lead.name} must receive paseo_bot_request_approval`,
      );
      assert.ok(
        toolNames.includes("paseo_bot_list_projects"),
        `${lead.name} must receive paseo_bot_list_projects`,
      );
      assert.ok(
        toolNames.includes("paseo_bot_handoff_to_project_lead"),
        `${lead.name} must receive paseo_bot_handoff_to_project_lead`,
      );
      const promptJoined = ((res.appendSystemPrompt as string[]) ?? []).join("\n");
      assert.match(promptJoined, /paseo_bot_request_approval/);
      assert.match(promptJoined, /方案 A \/ 方案 B/);
    }
  } finally {
    await engine.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
