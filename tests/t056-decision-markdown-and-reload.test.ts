import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildMagicLinkApprovalPushText,
  buildPendingDecisionSummary,
  DECISION_CALLBACK_CONTRACT,
  detectPendingDecisionFromReply,
  extractDecisionOptions,
} from "../server/bridge.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-056: detectPendingDecisionFromReply captures ChatCompanion 09:22 Markdown-bold A/B decision and preserves options in summary & magic link", () => {
  const chatcompanion0922Reply = [
    "已完成盘点，请您一键确认以下两项：",
    "",
    "1. **方案 A（推荐）**：接入本机共享词表真源并开启 mtime 热加载，私聊与群聊实时一致。",
    "2. **方案 B**：维持两套独立配置，仅在发版时人工核对。",
    "",
    "另请确认 **是否一并纳入** 历史别名兼容清洗。",
    "请回复 **「方案 A / 方案 B」**，批复后立刻启动实施。",
  ].join("\n");

  assert.equal(detectPendingDecisionFromReply(chatcompanion0922Reply), true);

  const extracted = extractDecisionOptions(chatcompanion0922Reply);
  assert.equal(extracted.options.length, 2);
  assert.match(extracted.options[0], /方案 A（推荐）/);
  assert.match(extracted.options[0], /共享词表真源/);
  assert.match(extracted.options[1], /方案 B/);
  assert.match(extracted.options[1], /维持两套独立配置/);

  const summary = buildPendingDecisionSummary(chatcompanion0922Reply, "8821");
  assert.match(summary, /方案 A（推荐）/);
  assert.match(summary, /方案 B/);
  assert.match(summary, /直接回「选A」或「选B」/);

  const magicText = buildMagicLinkApprovalPushText({
    sourceGroup: "社区伴侣项目组",
    title: "词表同步方案拍板",
    linkUrl: "https://example.test/a/tok123",
    shortCode: "8821",
    options: [
      { label: "方案 A（推荐）", description: "接入本机共享词表真源并开启 mtime 热加载" },
      { label: "方案 B", description: "维持两套独立配置，仅在发版时人工核对" },
    ],
    kind: "decision",
  });
  assert.match(magicText, /方案 A（推荐）/);
  assert.match(magicText, /方案 B/);
  assert.match(magicText, /https:\/\/example\.test\/a\/tok123/);
});

test("T-056: Markdown bold/italic variants and structural multi-option tail guard never miss real decisions while keeping 0 false positives on governance reports", () => {
  const boldAndStructuralPositives = [
    [
      "关于告警降噪，有两个候选策略：",
      "- **方案 A（推荐）**：仅保留高危风控与人工重要来信。",
      "- **方案 B**：全量静默该发件域。",
      "请回复 __「方案 A / 方案 B」__。",
    ].join("\n"),
    [
      "本次升级准备了两个路径：",
      "**1. 方案 A（推荐）**：灰度放量 20% 观察 24h。",
      "**2. 方案 B**：全量直接切换。",
      "您看按哪套推进？",
    ].join("\n"),
    [
      "请您先确认 **是否一并纳入** 历史归档会话的清理范围，批复后立即执行。",
    ].join("\n"),
    [
      "已拟定两套方案：",
      "- 方案 A：建立统一真源并自动同步。",
      "- 方案 B：保持现状。",
      "批复后立刻启动方案 A；若维持方案 B 则无需回复。",
    ].join("\n"),
  ];

  for (const sample of boldAndStructuralPositives) {
    assert.equal(
      detectPendingDecisionFromReply(sample),
      true,
      `Expected pending decision to be captured: ${sample}`,
    );
  }

  const governanceZeroFalsePositives = [
    [
      "已记入 ADR-019：未来遇到含 **「方案 A / 方案 B」** 需要老板拍板的场景，必须保留完整选项。",
      "本条仅作同步，无需回复。",
    ].join("\n"),
    [
      "规范已更新：",
      "- 方案 A：高危操作必须走 Sentinel 确认。",
      "- 方案 B：只读查询自动放行。",
      "以上规范已落盘并热重载生效，当前无待办。",
    ].join("\n"),
    [
      "已完成 T-056 全部自检（130/130 全绿）并归档，无需老板确认。",
    ].join("\n"),
    [
      "本次发布已上线闭环：",
      "- 方案 A 已作为默认策略落盘生效。",
      "- 方案 B 已废弃归档。",
      "已完成交付并同步台账。",
    ].join("\n"),
  ];

  for (const memo of governanceZeroFalsePositives) {
    assert.equal(
      detectPendingDecisionFromReply(memo),
      false,
      `Pure governance/completion report must NOT trigger pending decision: ${memo}`,
    );
  }
});

test("T-056: L0 direct project dispatch prompt (l0CoordPrompt) includes DECISION_CALLBACK_CONTRACT", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t056-l0-"));
  const homeDir = path.join(rootDir, "home");
  const projDir = path.join(rootDir, "travel-concierge");
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(path.join(projDir, ".company"), { recursive: true });
  await fs.writeFile(
    path.join(projDir, ".company", "agent-card.json"),
    JSON.stringify(
      {
        version: 1,
        company: "差旅礼遇管家",
        summary: "信用卡、PP卡、龙腾贵宾厅与里程酒店会籍顾问",
        tags: ["PP卡", "Priority Pass", "龙腾", "信用卡", "贵宾厅"],
        utterances: ["明年用什么PP卡合适", "帮我选一张带无限PP卡的信用卡"],
        negativeTags: [],
      },
      null,
      2,
    ),
    "utf8",
  );

  const store = new BotStateStore(rootDir);
  const engine = new ProactiveEngine({ store });
  const sentPrompts: Array<{ agentId: string; text: string }> = [];

  const fakeServer = {
    addHook: () => () => {},
  };

  const fakePaseo = {
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              id: "lead_card_1",
              workspaceId: "wks_card",
              cwd: projDir,
              title: "项目负责人",
              status: "idle",
              archivedAt: null,
              provider: "antigravity",
              model: "gemini-4-neon",
              labels: {
                company: "差旅礼遇管家",
                dept: "lead",
                role: "lead",
                lifecycle: "core",
              },
            },
          },
        ],
      }),
      ref: (id: string) => ({
        id,
        refresh: async () => ({
          agent: {
            id,
            workspaceId: "wks_card",
            cwd: projDir,
            title: "项目负责人",
            status: "idle",
            archivedAt: null,
            provider: "antigravity",
            model: "gemini-4-neon",
            labels: {
              company: "差旅礼遇管家",
              dept: "lead",
              role: "lead",
              lifecycle: "core",
            },
          },
        }),
        send: async (text: string) => {
          sentPrompts.push({ agentId: id, text });
        },
        archive: async () => {},
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "wks_card",
            title: "差旅礼遇管家",
            projectRootPath: projDir,
            workspaceDirectory: projDir,
            archivingAt: null,
            background: false,
            internal: false,
          },
        ],
      }),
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

    await engine.sendChatMessage({
      text: "帮我核查一下明年用什么PP卡合适，并整理对比方案",
      cwd: projDir,
    });

    assert.equal(sentPrompts.length, 1, "Expected L0 direct dispatch to project lead");
    assert.equal(sentPrompts[0].agentId, "lead_card_1");
    assert.match(sentPrompts[0].text, /\[BOT-REQ:req_[a-z0-9]+\]/);
    assert.ok(
      sentPrompts[0].text.includes(DECISION_CALLBACK_CONTRACT),
      "L0 direct dispatch prompt must include DECISION_CALLBACK_CONTRACT",
    );
  } finally {
    await engine.stop();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("T-056: start() invalidates stale l1AgentId & generalAgentId on reload and archives idle ones once Paseo attaches without killing running ones", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t056-reload-"));
  const store = new BotStateStore(dir);
  await store.load();
  await store.mutate((draft) => {
    draft.l1AgentId = "stale_l1_idle";
    draft.generalAgentId = "stale_general_idle";
  });

  const archivedIds: string[] = [];
  const statuses: Record<string, string> = {
    stale_l1_idle: "idle",
    stale_general_idle: "idle",
  };

  const fakePaseo = {
    agents: {
      list: async () => ({ entries: [] }),
      ref: (id: string) => ({
        id,
        refresh: async () => ({
          agent: {
            id,
            status: statuses[id] ?? "idle",
            archivedAt: null,
          },
        }),
        archive: async () => {
          archivedIds.push(id);
        },
      }),
    },
    workspaces: {
      list: async () => ({ entries: [] }),
    },
  };

  const engine = new ProactiveEngine({ store });
  try {
    await engine.start(
      { addHook: () => () => {} } as never,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: dir,
            memoryFilePath: path.join(dir, "MEMORY.md"),
            webhookEnabled: false,
            desktopNotify: false,
          },
        }),
        subscribe: () => () => undefined,
      } as never,
    );

    assert.equal(store.get().l1AgentId, null, "l1AgentId must be cleared on plugin start/reload");
    assert.equal(
      store.get().generalAgentId,
      null,
      "generalAgentId must be cleared on plugin start/reload",
    );

    // Attach Paseo after start() -> deferred stale idle resident archives should drain
    engine.attachPaseo(fakePaseo as never);
    await new Promise((r) => setTimeout(r, 30));

    assert.ok(archivedIds.includes("stale_l1_idle"), "Idle stale l1AgentId should be archived");
    assert.ok(
      archivedIds.includes("stale_general_idle"),
      "Idle stale generalAgentId should be archived",
    );
  } finally {
    await engine.stop();
  }

  // Verify a running stale generalAgentId is cleared from state but NOT forcibly archived mid-turn
  await store.mutate((draft) => {
    draft.l1AgentId = null;
    draft.generalAgentId = "stale_general_running";
  });
  statuses.stale_general_running = "running";
  archivedIds.length = 0;

  const engine2 = new ProactiveEngine({ store });
  try {
    engine2.attachPaseo(fakePaseo as never);
    await engine2.start(
      { addHook: () => () => {} } as never,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: dir,
            memoryFilePath: path.join(dir, "MEMORY.md"),
            webhookEnabled: false,
            desktopNotify: false,
          },
        }),
        subscribe: () => () => undefined,
      } as never,
    );
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(store.get().generalAgentId, null, "Running stale generalAgentId pointer must still be cleared");
    assert.equal(
      archivedIds.includes("stale_general_running"),
      false,
      "Running stale generalAgentId must NOT be archived mid-turn",
    );
  } finally {
    await engine2.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
