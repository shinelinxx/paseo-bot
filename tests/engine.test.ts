import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendWishDraftImages,
  clearBotStore,
  clearWishDraftImages,
  getLiveBotSnapshot,
  getWishDraftImages,
  optimisticManageNativeSchedule,
  removeWishDraftImage,
  setLiveBotSnapshot,
} from "../client/store.ts";
import {
  MAX_ATTACHED_IMAGES,
  sendChatMessageRpc,
} from "../shared/contracts.ts";
import {
  applyApprovalResolutionMutation,
  cleanTaskTitle,
  extractDailyTime,
  extractIntervalSec,
  extractSuggestedActionsFromMarkdown,
  formatImageSummaryTag,
  hasDirectSessionReferenceHint,
  inferWorkspaceAndWatchPath,
  normalizeAgentImages,
  resolveWishSubmissionContent,
  routeDirectWishToSession,
  routeFollowUpCandidate,
  type RoutableAgentCandidate,
} from "../server/intent.ts";
import {
  parseInvalidModeError,
  pickCompatibleModeId,
} from "../server/launch-mode.ts";
import {
  BotStateStore,
  computeNormalizedHash,
  expandHomePath,
  shouldIgnoreWatchPath,
} from "../server/storage.ts";
import {
  buildNativeSchedulePromptWithGovernance,
  parseNativeScheduleRecord,
  readNativeSchedulesFromDisk,
  resolveScheduleCadenceArgs,
} from "../server/schedules.ts";
import {
  extractTidyPlanIdFromPrompt,
  inferSessionCategory,
  needsSessionAutoRename,
  normalizeSessionTitleFast,
  parseApprovedItemKeysFromMarkdown,
  renderTidyPlanMarkdown,
  scoreSessionTopicSimilarity,
  type SessionTidyPlan,
} from "../server/tidy.ts";

test("computeNormalizedHash ignores line-ending and trailing-space noise", () => {
  const h1 = computeNormalizedHash("line1  \r\nline2\n\n");
  const h2 = computeNormalizedHash("line1\nline2");
  const h3 = computeNormalizedHash("line1\nline3");
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
});

test("expandHomePath expands tilde prefixes cleanly", () => {
  assert.equal(expandHomePath("~"), os.homedir());
  assert.equal(
    expandHomePath("~/Documents/KnowledgeBase"),
    path.join(os.homedir(), "Documents", "KnowledgeBase"),
  );
  assert.equal(expandHomePath("/tmp/demo"), "/tmp/demo");
});

test("shouldIgnoreWatchPath filters git, obsidian, node_modules, and temp swap files", () => {
  assert.equal(shouldIgnoreWatchPath(".git/HEAD"), true);
  assert.equal(shouldIgnoreWatchPath(".obsidian/workspace.json"), true);
  assert.equal(shouldIgnoreWatchPath("node_modules/pkg/index.js"), true);
  assert.equal(shouldIgnoreWatchPath("00-Inbox/.#draft.md"), true);
  assert.equal(shouldIgnoreWatchPath("00-Inbox/note.md.tmp"), true);
  assert.equal(shouldIgnoreWatchPath("00-Inbox/idea.md"), false);
  assert.equal(shouldIgnoreWatchPath("00-Inbox/secret-draft.md", ["secret"]), true);
});

test("BotStateStore persists state atomically, guards self-writes, and appends memory notes", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-test-"));
  try {
    const store = new BotStateStore(tmpDir);
    await store.mutate((draft) => {
      draft.chiefAgentId = "agt_123";
      draft.wakeTimestamps.push(Date.now());
    });

    const reloaded = new BotStateStore(tmpDir);
    const loaded = await reloaded.load();
    assert.equal(loaded.chiefAgentId, "agt_123");
    assert.equal(reloaded.countRecentWakes(), 1);

    const memFile = path.join(tmpDir, "MEMORY.md");
    await store.writeMemory(memFile, "---\nupdated: 2026-01-01\n---\n\n# Memory\n- Hello");
    assert.equal(store.isSelfWritten(memFile), true);
    await store.appendMemoryNote(memFile, "低于 $50 的账单不用提醒");
    const content = await store.readMemory(memFile);
    assert.match(content, /低于 \$50 的账单不用提醒/);
    assert.doesNotMatch(content, /updated: 2026-01-01/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("extractDailyTime and extractIntervalSec parse natural Chinese schedules", () => {
  assert.equal(extractDailyTime("每天早上8点半汇总收件箱"), "08:30");
  assert.equal(extractDailyTime("每天晚上 9:15 检查日志"), "21:15");
  assert.equal(extractIntervalSec("每 15 分钟检查一次"), 900);
});

test("Approval auto-run promotion updates persisted state cleanly and stops double-writing legacy feed", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-curation-test-"));
  try {
    const store = new BotStateStore(tmpDir);
    const nowIso = new Date().toISOString();

    await store.mutate((draft) => {
      draft.triggers.push({
        id: "trg_1",
        name: "账单检查",
        description: "",
        kind: "schedule",
        enabled: true,
        governance: "require_approval",
        executionTarget: "scout_helper",
        cwd: tmpDir,
        prompt: "检查每日账单",
        ignorePatterns: [],
        debounceMs: 4000,
        pollIntervalSec: 3600,
        dailyTime: "08:30",
        cooldownSec: 60,
        createdAt: nowIso,
        updatedAt: nowIso,
        runCount: 1,
        silentCount: 0,
        notifyCount: 1,
        approvedCount: 0,
        noiseRules: [],
      });
      draft.approvals.push({
        id: "apr_1",
        createdAt: nowIso,
        status: "pending",
        title: "发送月度对账单邮件",
        actionSummary: "向财务邮箱发送对账单",
        payloadPreview: "To: finance@example.com\nSubject: 月度对账",
        riskLevel: "medium",
        followUpPrompt: "Send draft v1",
        cwd: tmpDir,
        triggerId: "trg_1",
        triggerName: "账单检查",
      });
    });

    await store.mutate((draft) => {
      const r = applyApprovalResolutionMutation(draft, {
        id: "apr_1",
        decision: "approved",
        editedFollowUpPrompt: "Send draft v2 (edited)",
        promoteTrust: true,
      });
      assert.equal(r.promotedTriggerName, "账单检查");
    });

    const reloaded = await new BotStateStore(tmpDir).load();
    assert.equal(reloaded.feed.length, 0);
    assert.equal(reloaded.triggers[0].governance, "notify");
    assert.equal(reloaded.triggers[0].approvedCount, 1);
    assert.equal(reloaded.approvals[0].followUpPrompt, "Send draft v2 (edited)");
    assert.equal(reloaded.approvals[0].promotedTrust, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("cleanTaskTitle strips redundant nested prefixes and extractSuggestedActionsFromMarkdown builds buttons", () => {
  assert.equal(
    cleanTaskTitle("子任务已完成：任务 · 检查当前所有工作区进度"),
    "检查当前所有工作区进度",
  );

  const report = [
    "### 待处理事项",
    "1. **完成 Google 人机验证（需手动点击）**",
    "2. **核对今日 4 笔限购订单记录**",
    "3. **确认是否给 `voice-clean` 增加实时语音自动切快模型功能**",
  ].join("\n");

  const actions = extractSuggestedActionsFromMarkdown(report);
  assert.equal(actions.length, 2);
  assert.match(actions[0].label, /核对今日 4 笔限购订单记录/);
  assert.match(actions[1].prompt ?? "", /voice-clean/);

  // Completed / retrospective summaries must NOT generate bogus follow-up buttons
  const completedSummary = [
    "### 已完成的 6 项界面合并与减负明细",
    "1. **单张动态卡片（11+ 个按钮 → 2～3 个）**",
    "5. **待确认审批卡（防误触单确认按钮）**",
    "   - [BotConsoleScreen.tsx](file:///home/demo/Documents/paseo/paseo-bot/client/BotConsoleScreen.tsx)",
    "- **已归档 10 个碎片工作区**",
    "- **6 个未置顶工作区归档记录**",
  ].join("\n");
  assert.equal(extractSuggestedActionsFromMarkdown(completedSummary).length, 0);
});

test("routeFollowUpCandidate routes multi-session summary follow-ups to the matching source session", () => {
  const candidates: RoutableAgentCandidate[] = [
    {
      id: "211b31ae-b40f-4833-a2d4-256cbf2953ab",
      title: "检查当前所有工作区进度",
      cwd: "/tmp/KnowledgeBase",
      workspaceId: "wks_kb",
      workspaceTitle: "KnowledgeBase",
      updatedAtMs: 1000,
    },
    {
      id: "529a6b80-1111-2222-3333-444444444444",
      title: "启动账号日常任务",
      cwd: "/tmp/DemoWarmup",
      workspaceId: "wks_warmup",
      workspaceTitle: "启动测试账号日常流程",
      updatedAtMs: 2000,
    },
    {
      id: "787df7e4-aaaa-bbbb-cccc-dddddddddddd",
      title: "修复插件麦克风延迟",
      cwd: "/tmp/plugins/voice-clean",
      workspaceId: "wks_voice",
      workspaceTitle: "排查软件语音转文字失败问题",
      updatedAtMs: 3000,
    },
  ];

  const multiSessionCard = [
    "已排查全部工作区，目前待确认事项如下：",
    "",
    "1. **完成测试账号登录流程**",
    "   - 来源：工作区「启动测试账号日常流程」➔ 子会话 `529a6b8`",
    "",
    "2. **确认是否给 `voice-clean` 增加实时语音自动切快模型功能**",
    "   - 来源：工作区「排查软件语音转文字失败问题」（会话 `787df7e`）",
  ].join("\n");

  // 1. Follow-up about voice-clean routes to 787df7e4-... (and extracted action also carries targetAgentId)
  const actions = extractSuggestedActionsFromMarkdown(multiSessionCard);
  const voiceAction = actions.find((a) => a.prompt?.includes("voice-clean"));
  assert.equal(voiceAction?.targetAgentId, "787df7e");

  const routeVoice = routeFollowUpCandidate({
    followUpPrompt: "确认给 voice-clean 增加实时语音自动切快模型功能",
    cardMarkdown: multiSessionCard,
    fallbackAgentId: "211b31ae-b40f-4833-a2d4-256cbf2953ab",
    candidates,
  });
  assert.equal(routeVoice?.agentId, "787df7e4-aaaa-bbbb-cccc-dddddddddddd");
  assert.equal(routeVoice?.routedAwayFromOrigin, true);

  // 2. Follow-up even without hex ID in card still routes via workspace title & project slug
  const cardWithoutIds = [
    "1. **检查测试账号登录状态** — 来源：工作区「启动测试账号日常流程」",
    "2. **给语音插件加上快模型切换** — 来源：工作区「排查软件语音转文字失败问题」",
  ].join("\n");
  const routeByWorkspace = routeFollowUpCandidate({
    followUpPrompt: "语音转文字那个插件直接按方案改吧",
    cardMarkdown: cardWithoutIds,
    fallbackAgentId: "211b31ae-b40f-4833-a2d4-256cbf2953ab",
    candidates,
  });
  assert.equal(routeByWorkspace?.agentId, "787df7e4-aaaa-bbbb-cccc-dddddddddddd");
  assert.equal(routeByWorkspace?.routedAwayFromOrigin, true);

  // 3. Generic meta follow-up about the summary itself stays safely on fallbackAgentId
  const routeGeneric = routeFollowUpCandidate({
    followUpPrompt: "把上面这几条按优先级重新排个表格",
    cardMarkdown: multiSessionCard,
    fallbackAgentId: "211b31ae-b40f-4833-a2d4-256cbf2953ab",
    candidates,
  });
  assert.equal(routeGeneric?.agentId, "211b31ae-b40f-4833-a2d4-256cbf2953ab");
  assert.equal(routeGeneric?.routedAwayFromOrigin, false);
});

test("routeDirectWishToSession locates explicitly referenced sessions and leaves fresh wishes untouched", () => {
  const candidates: RoutableAgentCandidate[] = [
    {
      id: "787df7e4-aaaa-bbbb-cccc-dddddddddddd",
      title: "修复插件麦克风延迟",
      cwd: "/tmp/plugins/voice-clean",
      workspaceId: "wks_voice",
      workspaceTitle: "排查软件语音转文字失败问题",
      updatedAtMs: 3000,
    },
    {
      id: "529a6b80-1111-2222-3333-444444444444",
      title: "启动账号日常任务",
      cwd: "/tmp/DemoWarmup",
      workspaceId: "wks_warmup",
      workspaceTitle: "启动测试账号日常流程",
      updatedAtMs: 2000,
    },
  ];

  // 1. Explicit session prefix routes to existing session (so its original model is preserved)
  const byId = routeDirectWishToSession({
    wish: "继续在会话 787df7e 里把测试补完",
    candidates,
  });
  assert.equal(byId?.agentId, "787df7e4-aaaa-bbbb-cccc-dddddddddddd");

  // 2. Explicit quoted workspace title routes to existing session
  const byWorkspace = routeDirectWishToSession({
    wish: "帮我在工作区「启动测试账号日常流程」继续检查一下状态",
    candidates,
  });
  assert.equal(byWorkspace?.agentId, "529a6b80-1111-2222-3333-444444444444");

  // 3. Fresh general wish returns null so it spawns a new session with the console-selected model
  const fresh = routeDirectWishToSession({
    wish: "帮我整理今天知识库 00-Inbox 里的新草稿并生成总结",
    candidates,
  });
  assert.equal(fresh, null);
});

test("inferWorkspaceAndWatchPath matches paseo-bot, known workspaces, and MEMORY.md workspace map", () => {
  const defaultCwd = "~/Documents/KnowledgeBase";
  const known = [
    { cwd: "/home/demo/Documents/KnowledgeBase", label: "KnowledgeBase" },
    { cwd: "/home/demo/Documents/AlphaCommerce", label: "AlphaCommerce" },
    { cwd: "/home/demo/Documents/paseo/paseo-bot", label: "paseo-bot" },
  ];
  const memoryMap = [
    "## 2. 常用工作区地图",
    "- **个人知识库**：`/home/demo/Documents/KnowledgeBase`",
    "- **Amazon / 业务自动化**：`/home/demo/Documents/AlphaCommerce`",
    "- **Paseo 插件源码**：`/home/demo/Documents/paseo/paseo-bot`",
  ].join("\n");

  const bySpacedName = inferWorkspaceAndWatchPath(
    "帮我优化一下 paseo bot 的交互与性能",
    defaultCwd,
    known,
    memoryMap,
  );
  assert.equal(bySpacedName.cwd, "/home/demo/Documents/paseo/paseo-bot");

  const byProjectName = inferWorkspaceAndWatchPath(
    "检查 AlphaCommerce 今日未报单记录",
    defaultCwd,
    known,
    memoryMap,
  );
  assert.equal(byProjectName.cwd, "/home/demo/Documents/AlphaCommerce");

  const byMemoryKeyword = inferWorkspaceAndWatchPath(
    "帮我核对一下今天 Amazon 订单发货和报单情况",
    defaultCwd,
    [],
    memoryMap,
  );
  assert.equal(byMemoryKeyword.cwd, "/home/demo/Documents/AlphaCommerce");

  const byMemoryChineseLabel = inferWorkspaceAndWatchPath(
    "看一下 Paseo 插件源码 里的菜单按钮",
    defaultCwd,
    [],
    memoryMap,
  );
  assert.equal(byMemoryChineseLabel.cwd, "/home/demo/Documents/paseo/paseo-bot");
});

test("applyApprovalResolutionMutation marks linked inline approval message read and resolved", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-apr-sync-"));
  try {
    const store = new BotStateStore(tmpDir);
    const nowIso = new Date().toISOString();
    await store.mutate((draft) => {
      draft.approvals.push({
        id: "apr_sync_1",
        createdAt: nowIso,
        status: "pending",
        title: "回复客户确认邮件",
        actionSummary: "发送确认邮件给 client@example.com",
        riskLevel: "medium",
        followUpPrompt: "Send mail",
        cwd: tmpDir,
      });
      draft.messages.push({
        id: "msg_apr_1",
        createdAt: nowIso,
        role: "assistant",
        kind: "approval",
        text: "待确认：回复客户确认邮件",
        approvalId: "apr_sync_1",
        images: [],
        links: [],
        quickActions: [],
        status: "done",
        unread: true,
      });
    });

    await store.mutate((draft) => {
      applyApprovalResolutionMutation(draft, {
        id: "apr_sync_1",
        decision: "approved",
      });
    });

    const state = store.get();
    assert.equal(state.approvals[0].status, "approved");
    assert.equal(state.messages[0].unread, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("BotStateStore auto-prunes stale completed self_wake triggers beyond retention window", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-prune-test-"));
  try {
    const store = new BotStateStore(tmpDir);
    const oldIso = new Date(Date.now() - 48 * 3600_000).toISOString();
    const nowIso = new Date().toISOString();

    await store.mutate((draft) => {
      draft.triggers.push({
        id: "trg_perm",
        name: "每日汇总",
        description: "",
        kind: "schedule",
        enabled: true,
        governance: "notify",
        executionTarget: "scout_helper",
        cwd: tmpDir,
        prompt: "Summary",
        ignorePatterns: [],
        debounceMs: 4000,
        pollIntervalSec: 3600,
        cooldownSec: 60,
        createdAt: nowIso,
        updatedAt: nowIso,
        runCount: 5,
        silentCount: 0,
        notifyCount: 5,
        approvedCount: 0,
        noiseRules: [],
      });
      for (let i = 0; i < 15; i += 1) {
        draft.triggers.push({
          id: `trg_sw_${i}`,
          name: `稍后提醒 ${i}`,
          description: "",
          kind: "self_wake",
          enabled: false,
          governance: "notify",
          executionTarget: "scout_helper",
          cwd: tmpDir,
          prompt: "Wake",
          ignorePatterns: [],
          debounceMs: 4000,
          pollIntervalSec: 300,
          cooldownSec: 0,
          createdAt: oldIso,
          updatedAt: oldIso,
          lastTriggeredAt: oldIso,
          runCount: 1,
          silentCount: 0,
          notifyCount: 1,
          approvedCount: 0,
          noiseRules: [],
        });
      }
    });

    const state = store.get();
    assert.equal(state.triggers.length, 1);
    assert.equal(state.triggers[0].id, "trg_perm");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("hasDirectSessionReferenceHint quickly detects explicit session/workspace references and skips normal wishes", () => {
  // Positive cases
  assert.equal(hasDirectSessionReferenceHint("继续在会话 787df7e 里把测试补完"), true);
  assert.equal(hasDirectSessionReferenceHint("查看子会话 `529a6b8` 的进度"), true);
  assert.equal(hasDirectSessionReferenceHint("打开 conversation://787df7e4-aaaa-bbbb 继续"), true);
  assert.equal(
    hasDirectSessionReferenceHint("检查 787df7e4-aaaa-bbbb-cccc-dddddddddddd 的输出"),
    true,
  );
  assert.equal(hasDirectSessionReferenceHint("在 session abc1234 中继续"), true);
  assert.equal(hasDirectSessionReferenceHint("帮我在工作区「启动测试账号日常流程」继续检查"), true);
  assert.equal(hasDirectSessionReferenceHint('Continue in workspace "voice-clean"'), true);

  // Negative cases (normal wishes should skip agents.list + workspaces.list)
  assert.equal(hasDirectSessionReferenceHint(""), false);
  assert.equal(hasDirectSessionReferenceHint("帮我整理今天知识库 00-Inbox 里的新草稿并生成总结"), false);
  assert.equal(hasDirectSessionReferenceHint("检查 AlphaCommerce 今日未报单记录"), false);
  assert.equal(hasDirectSessionReferenceHint("检查当前所有工作区与近期后台子任务的最新进度"), false);
  assert.equal(hasDirectSessionReferenceHint("工作区「   」"), false);
});

test("normalizeSessionTitleFast rewrites colloquial prompts into [Category] concise titles and preserves structured titles", () => {
  assert.equal(
    needsSessionAutoRename(
      "需要一个会话整理工具，自动重命名，自动合并归档，现在的痛点是每次起个任务我都会起个会话，不知道有没有什么好的方式。",
    ),
    true,
  );
  const r1 = normalizeSessionTitleFast({
    currentTitle:
      "需要一个会话整理工具，自动重命名，自动合并归档，现在的痛点是每次起个任务我都会起个会话，不知道有没有什么好的方式。",
    cwd: "/home/demo/Documents/General",
  });
  assert.equal(r1.category, "Paseo");
  assert.equal(r1.title, "[Paseo] 会话自动重命名与合并归档");
  assert.equal(needsSessionAutoRename(r1.title), false);

  const r2 = normalizeSessionTitleFast({
    currentTitle: "排查 cloudflare dns 子域名解析失败问题",
    cwd: "/home/demo/Documents/General",
  });
  assert.equal(r2.category, "网络");
  assert.match(r2.title, /^\[网络\]/);

  const r3 = normalizeSessionTitleFast({
    currentTitle: "paseo-bot的主题功能不要了吧，太杂了",
    cwd: "/home/demo/Documents/General",
  });
  assert.equal(r3.category, "插件");
  assert.equal(inferSessionCategory("整理 obsidian 笔记整理 知识库目录", "/tmp"), "知识库");

  // Vague short prompt ("怎么办") falls back to assistantReply topic
  const r4 = normalizeSessionTitleFast({
    currentTitle: "怎么办",
    firstPrompt: "怎么办",
    assistantReply: "### 解决 Cloudflare DNS 解析超时问题\n你可以先刷新本地缓存…",
    cwd: "/home/demo/Documents/General",
  });
  assert.equal(r4.title, "[网络] 解决 Cloudflare DNS 解析超时问题");

  // Company department tabs and Paseo Bot internal threads are preserved as-is
  assert.equal(needsSessionAutoRename("研发部"), false);
  assert.equal(needsSessionAutoRename("Paseo Bot · 首席幕僚"), false);
});

test("scoreSessionTopicSimilarity clusters same-topic threads while keeping distinct tasks separate", () => {
  const cwd = "/home/demo/Documents/General";
  const dnsMorning = {
    title: "Cloudflare 配置 example.com 子域名 DNS 路由",
    category: "网络",
    cwd,
  };
  const dnsEvening = {
    title: "排查 Cloudflare example.com 子域名 DNS 解析超时",
    category: "网络",
    cwd,
  };
  const unrelatedPlugin = {
    title: "排查 Paseo 手机端启动卡顿是由插件还是文件引起",
    category: "Paseo",
    cwd,
  };
  const anotherPlugin = {
    title: "评估 Paseo 跨 Provider 通用 MCP 配置插件设计",
    category: "插件",
    cwd,
  };

  assert.ok(scoreSessionTopicSimilarity(dnsMorning, dnsEvening) >= 38);
  assert.ok(scoreSessionTopicSimilarity(dnsMorning, unrelatedPlugin) < 20);
  assert.ok(scoreSessionTopicSimilarity(unrelatedPlugin, anotherPlugin) < 38);
});

test("renderTidyPlanMarkdown and parseApprovedItemKeysFromMarkdown respect unchecked or deleted checklist items", () => {
  const plan: SessionTidyPlan = {
    id: "tidy_demo_123",
    createdAt: "2026-11-26T16:00:00.000Z",
    scannedWorkspaces: 10,
    scannedAgents: 8,
    writeObsidianDigest: true,
    obsidianInboxDir: "/tmp/00-Inbox",
    hubs: [
      {
        itemKey: "hub_1",
        cwd: "/home/demo/Documents/General",
        projectLabel: "General",
        hubTitle: "📌 日常总控 · General",
        duplicateLocalCount: 6,
      },
    ],
    renames: [
      {
        itemKey: "ren_1",
        agentId: "agt_1",
        shortAgentId: "agt_1",
        cwd: "/home/demo/Documents/General",
        category: "网络",
        previousTitle: "帮我看看 dns 怎么一直超时...",
        nextTitle: "[网络] 排查 DNS 解析超时",
      },
      {
        itemKey: "ren_2",
        agentId: "agt_2",
        shortAgentId: "agt_2",
        cwd: "/home/demo/Documents/General",
        category: "插件",
        previousTitle: "paseo-bot 的主题功能不要了吧",
        nextTitle: "[插件] 精简 paseo-bot 主题功能",
      },
    ],
    merges: [],
    archives: [],
  };

  const md = renderTidyPlanMarkdown(plan);
  assert.equal(extractTidyPlanIdFromPrompt(md), "tidy_demo_123");
  assert.deepEqual(
    [...parseApprovedItemKeysFromMarkdown(md, plan)].sort(),
    ["hub_1", "ren_1", "ren_2"],
  );

  const editedMd = md.replace("- [x] `[@ren_1]`", "- [ ] `[@ren_1]`");
  assert.deepEqual(
    [...parseApprovedItemKeysFromMarkdown(md, plan)].sort(),
    ["hub_1", "ren_1", "ren_2"],
  );
  assert.deepEqual(
    [...parseApprovedItemKeysFromMarkdown(editedMd, plan)].sort(),
    ["hub_1", "ren_2"],
  );
});

test("pickCompatibleModeId falls back cleanly when cwd lacks 'auto' mode", () => {
  const knowledgeBaseModes = ["default", "accept-edits", "plan", "full-access"];
  const generalModes = ["default", "accept-edits", "auto", "plan", "full-access"];

  assert.equal(pickCompatibleModeId("auto", knowledgeBaseModes), "accept-edits");
  assert.equal(pickCompatibleModeId("auto", generalModes), "auto");
  assert.equal(pickCompatibleModeId("full-access", knowledgeBaseModes), "full-access");
  assert.equal(pickCompatibleModeId("auto", ["default", "plan"]), "default");
  assert.equal(pickCompatibleModeId("auto", ["build", "plan"]), "build");
  assert.equal(pickCompatibleModeId("auto", []), undefined);
});

test("parseInvalidModeError extracts rejected mode and available modes from Paseo errors", () => {
  const err = new Error(
    "Invalid mode 'auto' for provider 'antigravity'. Available modes: default, accept-edits, plan, full-access",
  );
  const parsed = parseInvalidModeError(err);
  assert.deepEqual(parsed, {
    rejectedMode: "auto",
    availableModes: ["default", "accept-edits", "plan", "full-access"],
  });

  const claudeErr = new Error(
    "Invalid mode 'auto' for Claude provider. Valid modes: default, acceptEdits, plan",
  );
  assert.deepEqual(parseInvalidModeError(claudeErr), {
    rejectedMode: "auto",
    availableModes: ["default", "acceptEdits", "plan"],
  });

  assert.equal(parseInvalidModeError(new Error("Network timeout")), null);
});

test("sendChatMessageRpc validates pasted image attachments", () => {
  const sampleImage = {
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    mimeType: "image/png",
    name: "screenshot.png",
  };

  // Image-only message is allowed
  const imageOnly = sendChatMessageRpc.input.safeParse({
    text: "",
    images: [sampleImage],
  });
  assert.equal(imageOnly.success, true);

  // Text + image is allowed
  const textAndImage = sendChatMessageRpc.input.safeParse({
    text: "帮我看看这张截图的报错",
    images: [sampleImage],
  });
  assert.equal(textAndImage.success, true);

  // Empty text without images is rejected
  const empty = sendChatMessageRpc.input.safeParse({ text: "   " });
  assert.equal(empty.success, false);

  // Non-image mimeType is rejected
  const badMime = sendChatMessageRpc.input.safeParse({
    text: "test",
    images: [{ data: "abc", mimeType: "application/pdf" }],
  });
  assert.equal(badMime.success, false);

  // Exceeding MAX_ATTACHED_IMAGES is rejected
  const tooMany = sendChatMessageRpc.input.safeParse({
    text: "test",
    images: Array.from({ length: MAX_ATTACHED_IMAGES + 1 }, () => sampleImage),
  });
  assert.equal(tooMany.success, false);
});

test("wish draft image store enforces max limit and removal", () => {
  clearBotStore();
  try {
    const makeImg = (n: number) => ({
      id: `img_${n}`,
      data: "AAAA",
      mimeType: "image/png",
      previewUri: "data:image/png;base64,AAAA",
      name: `shot-${n}.png`,
    });

    const firstBatch = appendWishDraftImages([makeImg(1), makeImg(2)]);
    assert.equal(firstBatch.added, 2);
    assert.equal(firstBatch.truncated, false);
    assert.equal(getWishDraftImages().length, 2);

    const overflowBatch = appendWishDraftImages(
      Array.from({ length: MAX_ATTACHED_IMAGES }, (_, idx) => makeImg(idx + 10)),
    );
    assert.equal(overflowBatch.added, MAX_ATTACHED_IMAGES - 2);
    assert.equal(overflowBatch.truncated, true);
    assert.equal(getWishDraftImages().length, MAX_ATTACHED_IMAGES);

    removeWishDraftImage("img_1");
    assert.equal(getWishDraftImages().length, MAX_ATTACHED_IMAGES - 1);

    clearWishDraftImages();
    assert.equal(getWishDraftImages().length, 0);
  } finally {
    clearBotStore();
  }
});

test("normalizeAgentImages and resolveWishSubmissionContent handle data URLs, raw base64, and image-only wishes", () => {
  const sampleB64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  assert.deepEqual(
    normalizeAgentImages([
      { data: `data:image/jpeg;base64,${sampleB64}`, mimeType: "image/png" },
      { data: `  ${sampleB64}\n`, mimeType: "image/webp" },
      { data: "   ", mimeType: "image/png" },
      { data: sampleB64, mimeType: "application/pdf" },
    ]),
    [
      { data: sampleB64, mimeType: "image/jpeg" },
      { data: sampleB64, mimeType: "image/webp" },
    ],
  );

  assert.equal(formatImageSummaryTag(0), "");
  assert.equal(formatImageSummaryTag(1), "[附 1 张图片]");
  assert.equal(formatImageSummaryTag(3), "[附 3 张图片]");

  const imageOnly = resolveWishSubmissionContent({
    wish: "  ",
    images: [{ data: `data:image/png;base64,${sampleB64}`, mimeType: "image/png" }],
  });
  assert.equal(imageOnly.cleanWish, "");
  assert.equal(imageOnly.baseLabel, "图片任务");
  assert.equal(imageOnly.feedSummaryText, "[附 1 张图片]");
  assert.match(imageOnly.effectiveWishText, /附带的图片/);
  assert.deepEqual(imageOnly.attachedImages, [{ data: sampleB64, mimeType: "image/png" }]);

  const textWithImages = resolveWishSubmissionContent({
    wish: "帮我看下这两个报错截图",
    images: [
      { data: sampleB64, mimeType: "image/png" },
      { data: sampleB64, mimeType: "image/jpeg" },
    ],
  });
  assert.equal(textWithImages.baseLabel, "帮我看下这两个报错截图");
  assert.equal(textWithImages.feedSummaryText, "帮我看下这两个报错截图\n\n[附 2 张图片]");
  assert.equal(textWithImages.effectiveWishText, "帮我看下这两个报错截图");
  assert.equal(textWithImages.attachedImages.length, 2);
});

test("unified native schedules helpers parse disk JSON, convert cadence, and update store optimistically", async () => {
  assert.deepEqual(
    resolveScheduleCadenceArgs({ dailyTime: "08:30", timezone: "Asia/Shanghai" }),
    { mode: "cron", cron: "30 8 * * *", timezone: "Asia/Shanghai" },
  );
  assert.deepEqual(
    resolveScheduleCadenceArgs({
      cron: "30  9,21  * * *",
      dailyTime: "08:30",
      timezone: "Asia/Shanghai",
    }),
    { mode: "cron", cron: "30 9,21 * * *", timezone: "Asia/Shanghai" },
  );
  assert.deepEqual(resolveScheduleCadenceArgs({ everySec: 1800 }), {
    mode: "every",
    every: "30m",
  });
  assert.deepEqual(resolveScheduleCadenceArgs({ everySec: 7200 }), {
    mode: "every",
    every: "2h",
  });

  const wrapped = buildNativeSchedulePromptWithGovernance("检查每日待办", "notify", [
    "低于 $50 不提醒",
  ]);
  assert.match(wrapped, /低于 \$50 不提醒/);
  assert.match(wrapped, /paseo_bot_report_outcome/);
  // Already-instrumented prompt should not duplicate linkage block
  assert.equal(
    buildNativeSchedulePromptWithGovernance(wrapped, "notify"),
    wrapped,
  );

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-sched-test-"));
  try {
    await fs.writeFile(
      path.join(tmpDir, "sched_1.json"),
      JSON.stringify({
        id: "sched_1",
        name: "每日 22:30 会话自动整理",
        prompt: "整理工作区与会话",
        cadence: {
          type: "cron",
          expression: "30 22 * * *",
          timezone: "Asia/Shanghai",
        },
        target: {
          type: "new-agent",
          config: {
            provider: "antigravity",
            model: "gemini-4-neon",
            modeId: "full-access",
            cwd: "/home/demo/KnowledgeBase",
          },
        },
        status: "active",
        createdAt: "2026-11-27T01:00:00.000Z",
        nextRunAt: "2026-11-27T14:30:00.000Z",
        lastRunAt: "2026-11-26T14:31:00.000Z",
        runs: [
          {
            id: "r1",
            status: "succeeded",
            agentId: "agt_run_1",
            error: null,
          },
        ],
      }),
      "utf8",
    );

    const list = await readNativeSchedulesFromDisk(tmpDir);
    assert.ok(list);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, "sched_1");
    assert.equal(list[0].cronExpression, "30 22 * * *");
    assert.equal(list[0].timezone, "Asia/Shanghai");
    assert.equal(list[0].provider, "antigravity/gemini-4-neon");
    assert.equal(list[0].cwd, "/home/demo/KnowledgeBase");
    assert.equal(list[0].lastRunStatus, "succeeded");
    assert.equal(list[0].lastRunAgentId, "agt_run_1");
    assert.equal(list[0].runCount, 1);

    const parsedSummary = parseNativeScheduleRecord({
      id: "sched_2",
      name: "Summary Row",
      cadence: "cron:30 9,21 * * * (Asia/Shanghai)",
      target: "new-agent:antigravity/gemini-4-neon",
      status: "paused",
    });
    assert.ok(parsedSummary);
    assert.equal(parsedSummary.cronExpression, "30 9,21 * * *");
    assert.equal(parsedSummary.provider, "antigravity/gemini-4-neon");

    clearBotStore();
    setLiveBotSnapshot({
      ...getLiveBotSnapshot(),
      nativeSchedules: list,
    });
    optimisticManageNativeSchedule("sched_1", "pause");
    assert.equal(getLiveBotSnapshot().nativeSchedules[0].status, "paused");
    optimisticManageNativeSchedule("sched_1", "resume");
    assert.equal(getLiveBotSnapshot().nativeSchedules[0].status, "active");
    optimisticManageNativeSchedule("sched_1", "delete");
    assert.equal(getLiveBotSnapshot().nativeSchedules.length, 0);
  } finally {
    clearBotStore();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
