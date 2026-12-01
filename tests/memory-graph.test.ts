import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ActiveThreadContextSchema,
  ListMemoryFactsOutputSchema,
  MemoryEdgeSchema,
  MemoryFactSchema,
  type MemoryFact,
} from "../shared/contracts.ts";
import {
  DEFAULT_ACTIVE_THREAD_TTL_MS,
  MemoryGraphStore,
  applyMemoryReconciliationInPlace,
  computeNextActiveThreadContext,
  isActiveThreadContextFresh,
  parseMemoryExtractionResponse,
  parseMemoryMarkdownToBootstrapItems,
  rewriteContextualIntent,
  sanitizeProjectKey,
  searchMemoryGraph,
  shouldSkipMemoryExtraction,
  tokenizeBilingual,
  type MemoryGraphFile,
} from "../server/memory-graph.ts";
import { classifyMessageTier } from "../server/router.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";

test("bilingual tokenizer and hybrid BM25 retrieval score Chinese/English facts rapidly", () => {
  const tokens = tokenizeBilingual("Cloudflare Tunnel 域名续费 alpha-service");
  assert.ok(tokens.includes("cloudflare"));
  assert.ok(tokens.includes("tunnel"));
  assert.ok(tokens.includes("alpha-service"));
  assert.ok(tokens.includes("域名"));
  assert.ok(tokens.includes("续费"));

  const nowIso = new Date().toISOString();
  const facts: MemoryFact[] = [
    {
      id: "fact_cf",
      fact: "主站使用 Cloudflare Tunnel 托管，域名为 example.net",
      category: "asset",
      entities: ["Cloudflare Tunnel", "example.net"],
      projectKey: "infra-ops",
      confidence: 0.92,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: "fact_other",
      fact: "每周五下午整理周报草稿",
      category: "preference",
      entities: ["周报"],
      confidence: 0.85,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
  // Add 300 filler facts to verify sub-millisecond/low-millisecond retrieval speed
  for (let i = 0; i < 300; i += 1) {
    facts.push({
      id: `fact_pad_${i}`,
      fact: `历史常规记录条目编号 ${i} 用于测试索引性能`,
      category: "knowledge",
      entities: [`条目${i}`],
      confidence: 0.7,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  const res = searchMemoryGraph({ facts, edges: [] }, "帮我查一下 example.net 的 Cloudflare 配置", {
    limit: 5,
  });
  assert.equal(res.facts[0]?.id, "fact_cf");
  assert.ok(res.facts.length <= 5);
  assert.ok(res.latencyMs < 25, `Expected fast in-memory search, got ${res.latencyMs}ms`);
});

test("temporal invalidation excludes superseded facts from default recall", () => {
  const nowIso = new Date().toISOString();
  const graph: MemoryGraphFile = {
    version: 1,
    facts: [
      {
        id: "fact_old_domain",
        fact: "旧个人博客域名 old-site.example 已启用续费提醒",
        category: "asset",
        entities: ["old-site.example", "博客域名"],
        confidence: 0.9,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    edges: [],
  };

  const summary = applyMemoryReconciliationInPlace(graph, [
    {
      op: "INVALIDATE",
      targetFactId: "fact_old_domain",
      fact: "个人博客已停用 old-site.example，改用 new-site.example",
      category: "asset",
      entities: ["new-site.example", "博客域名"],
      confidence: 0.95,
    },
  ]);

  assert.equal(summary.invalidated, 1);
  assert.equal(summary.added, 1);
  const oldFact = graph.facts.find((f) => f.id === "fact_old_domain");
  assert.ok(oldFact?.invalidatedAt);
  assert.ok(oldFact?.supersededBy);

  const searchRes = searchMemoryGraph(graph, "博客域名是什么");
  assert.ok(searchRes.facts.every((f) => f.id !== "fact_old_domain"));
  assert.ok(searchRes.facts.some((f) => f.fact.includes("new-site.example")));
});

test("1-hop entity graph expansion resolves project group from abbreviated entity", () => {
  const nowIso = new Date().toISOString();
  const graph: MemoryGraphFile = {
    version: 1,
    facts: [
      {
        id: "fact_card_rule",
        fact: "星辰白金卡每月 15 日前需完成消费达标核对",
        category: "asset",
        entities: ["星辰白金卡", "消费达标"],
        projectKey: "card-tracker-studio",
        confidence: 0.9,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: "fact_project_desc",
        fact: "卡务追踪项目组负责所有银行卡权益与账单规则维护",
        category: "project",
        entities: ["卡务追踪项目组"],
        projectKey: "card-tracker-studio",
        confidence: 0.9,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    edges: [
      {
        id: "edge_1",
        fromEntity: "星辰白金卡",
        relation: "handled_by",
        toEntity: "卡务追踪项目组",
        projectKey: "card-tracker-studio",
        updatedAt: nowIso,
      },
    ],
  };

  const res = searchMemoryGraph(graph, "白金卡这个月达标了吗");
  assert.ok(res.edges.some((e) => e.id === "edge_1"));
  assert.ok(res.inferredProjectKeys.includes("card-tracker-studio"));
  assert.ok(res.facts.some((f) => f.id === "fact_card_rule"));
});

test("ellipsis coreference rewriting resolves subject/project and aids L0 routing", () => {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const graph: MemoryGraphFile = {
    version: 1,
    facts: [
      {
        id: "fact_proj",
        fact: "星图仪表盘项目位于 ~/projects/starmap-ui",
        category: "project",
        entities: ["星图仪表盘", "starmap-ui"],
        projectKey: "starmap-ui",
        confidence: 0.95,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    edges: [
      {
        id: "edge_proj",
        fromEntity: "星图仪表盘",
        relation: "belongs_to",
        toEntity: "starmap-ui",
        projectKey: "starmap-ui",
        updatedAt: nowIso,
      },
    ],
    activeContext: {
      topicSummary: "排查星图仪表盘构建缓慢问题",
      activeEntities: ["星图仪表盘"],
      activeProjectKey: "starmap-ui",
      lastUserIntent: "看看星图仪表盘为什么构建这么慢",
      updatedAt: nowIso,
    },
  };

  const rewrite = rewriteContextualIntent(graph, {
    text: "帮我继续优化一下它",
    nowMs: nowMs + 5 * 60 * 1000, // 5 minutes later (within 30m TTL)
  });

  assert.equal(rewrite.hasEllipsisOrReference, true);
  assert.equal(rewrite.usedActiveContext, true);
  assert.equal(rewrite.switchedTopic, false);
  assert.equal(rewrite.resolvedProjectKey, "starmap-ui");
  assert.ok(rewrite.rewrittenIntent.includes("星图仪表盘"));
  assert.ok(rewrite.rewrittenIntent.includes("starmap-ui"));

  const tierDecision = classifyMessageTier({
    text: "帮我继续优化一下它",
    rewrittenIntent: rewrite.rewrittenIntent,
    resolvedProjectKey: rewrite.resolvedProjectKey,
    knownWorkspaces: [{ cwd: "/tmp/starmap-ui", label: "starmap-ui" }],
  });
  assert.equal(tierDecision.tier, "L2");
  assert.equal(tierDecision.reason, "tool_or_workspace_action");
});

test("ActiveThreadContext enforces 30-minute TTL decay and immediate topic switching (anti-stickiness)", () => {
  const baseMs = Date.parse("2026-11-29T10:00:00.000Z");
  const prevCtx = {
    topicSummary: "讨论星图仪表盘",
    activeEntities: ["星图仪表盘"],
    activeProjectKey: "starmap-ui",
    lastUserIntent: "查看星图仪表盘",
    updatedAt: new Date(baseMs).toISOString(),
  };

  // Within TTL
  assert.equal(isActiveThreadContextFresh(prevCtx, baseMs + 29 * 60 * 1000), true);
  // Past 30-min TTL
  assert.equal(
    isActiveThreadContextFresh(prevCtx, baseMs + DEFAULT_ACTIVE_THREAD_TTL_MS + 1000),
    false,
  );

  // Explicit new entity/project within TTL must switch topic immediately without stickiness
  const graph: MemoryGraphFile = {
    version: 1,
    facts: [
      {
        id: "fact_alpha",
        fact: "星图仪表盘使用 Vite 构建",
        category: "project",
        entities: ["星图仪表盘"],
        projectKey: "starmap-ui",
        confidence: 0.9,
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
      },
      {
        id: "fact_beta",
        fact: "邮件归档服务部署在 mail-archiver 仓库",
        category: "project",
        entities: ["邮件归档服务"],
        projectKey: "mail-archiver",
        confidence: 0.9,
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
      },
    ],
    edges: [],
    activeContext: prevCtx,
  };

  const rewrite = rewriteContextualIntent(graph, {
    text: "检查一下邮件归档服务的运行日志",
    nowMs: baseMs + 2 * 60 * 1000,
  });
  assert.equal(rewrite.switchedTopic, true);
  assert.equal(rewrite.usedActiveContext, false);
  assert.equal(rewrite.resolvedProjectKey, "mail-archiver");
  assert.ok(!rewrite.rewrittenIntent.includes("星图仪表盘"));

  const nextCtx = computeNextActiveThreadContext(
    prevCtx,
    {
      userText: "检查一下邮件归档服务的运行日志",
      entities: rewrite.resolvedEntities,
      projectKey: rewrite.resolvedProjectKey,
      switchedTopic: rewrite.switchedTopic,
    },
    baseMs + 2 * 60 * 1000,
  );
  assert.equal(nextCtx.activeProjectKey, "mail-archiver");
  assert.ok(!nextCtx.activeEntities.includes("星图仪表盘"));
});

test("cold-start bootstrap from MEMORY.md is lossless, idempotent, and supports list/delete RPCs", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mem-graph-"));
  try {
    const graphPath = path.join(tmpDir, "memory-graph.json");
    const memoryMdPath = path.join(tmpDir, "MEMORY.md");
    const rawMemoryMd = [
      "# Core Preferences",
      "- 回复尽量精炼，重点结论置顶。",
      "- `demo-app`：~/projects/demo-app 负责前端展示与测试",
      "- 主域名 `demo-site.example` 开启到期监控",
    ].join("\n");
    await fs.writeFile(memoryMdPath, rawMemoryMd, "utf8");

    const store = new MemoryGraphStore(graphPath);
    const importedCount = await store.bootstrapFromMemoryMarkdown(rawMemoryMd);
    assert.equal(importedCount, 3);

    // Original MEMORY.md must remain completely untouched
    const memoryAfter = await fs.readFile(memoryMdPath, "utf8");
    assert.equal(memoryAfter, rawMemoryMd);

    // Second bootstrap is idempotent (0 duplicates)
    const secondImport = await store.bootstrapFromMemoryMarkdown(rawMemoryMd);
    assert.equal(secondImport, 0);

    // Reload from disk to verify atomic persistence
    const reloaded = new MemoryGraphStore(graphPath);
    const listed = await reloaded.listFacts({ query: "demo-site.example", limit: 10 });
    const parsedOut = ListMemoryFactsOutputSchema.safeParse(listed);
    assert.equal(parsedOut.success, true);
    assert.ok(listed.facts.length >= 1);
    assert.ok(listed.facts[0].fact.includes("demo-site.example"));

    // Delete single fact
    const targetId = listed.facts[0].id;
    const deleted = await reloaded.deleteFact(targetId);
    assert.equal(deleted, true);

    const afterDelete = await reloaded.listFacts({ limit: 20 });
    assert.ok(afterDelete.facts.every((f) => f.id !== targetId));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("L0 extraction pre-filter skips chitchat and ProactiveEngine reconciles async L1 extraction", async () => {
  assert.equal(shouldSkipMemoryExtraction("好的"), true);
  assert.equal(shouldSkipMemoryExtraction("收到"), true);
  assert.equal(shouldSkipMemoryExtraction("进度"), true);
  assert.equal(shouldSkipMemoryExtraction("/pause"), true);
  assert.equal(shouldSkipMemoryExtraction("确认 1234"), true);
  assert.equal(shouldSkipMemoryExtraction("以后我的演示项目统一改名叫星云工坊"), false);

  const parsedOps = parseMemoryExtractionResponse(
    "```json\n" +
      JSON.stringify({
        operations: [
          {
            op: "ADD",
            fact: "演示项目统一改名为星云工坊",
            category: "project",
            entities: ["星云工坊"],
            projectKey: "nebula-studio",
            confidence: 0.92,
            edges: [
              {
                fromEntity: "星云工坊",
                relation: "handled_by",
                toEntity: "nebula-studio",
                projectKey: "nebula-studio",
              },
            ],
          },
        ],
      }) +
      "\n```",
  );
  assert.equal(parsedOps.length, 1);
  assert.equal(parsedOps[0].op, "ADD");

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mem-engine-"));
  try {
    const stateStore = new BotStateStore(path.join(tmpDir, "state.json"));
    const memStore = new MemoryGraphStore(path.join(tmpDir, "memory-graph.json"));
    let extractorCalls = 0;

    const engine = new ProactiveEngine({
      store: stateStore,
      memoryGraphStore: memStore,
      memoryExtractorRunner: async () => {
        extractorCalls += 1;
        return JSON.stringify({
          operations: [
            {
              op: "ADD",
              fact: "演示项目统一改名为星云工坊",
              category: "project",
              entities: ["星云工坊"],
              projectKey: "nebula-studio",
              confidence: 0.92,
            },
          ],
        });
      },
    });

    // Greeting should be skipped at L0 (0 calls)
    engine.scheduleAsyncMemoryExtraction({ userText: "收到" });
    await engine.waitForBackgroundChatTasks();
    assert.equal(extractorCalls, 0);

    // Meaningful statement triggers async extraction and persists fact
    engine.scheduleAsyncMemoryExtraction({
      userText: "以后我的演示项目统一改名叫星云工坊",
      assistantReply: "好的，已记住星云工坊。",
      sourceMessageId: "msg_test_1",
    });
    await engine.waitForBackgroundChatTasks();
    assert.equal(extractorCalls, 1);

    const listed = await engine.listMemoryFacts({ query: "星云工坊" });
    assert.equal(listed.facts.length, 1);
    assert.equal(listed.facts[0].projectKey, "nebula-studio");
    assert.equal(MemoryFactSchema.safeParse(listed.facts[0]).success, true);
    assert.equal(
      MemoryEdgeSchema.safeParse({
        id: "e1",
        fromEntity: "A",
        relation: "uses",
        toEntity: "B",
        updatedAt: new Date().toISOString(),
      }).success,
      true,
    );
    assert.equal(
      ActiveThreadContextSchema.safeParse({
        topicSummary: "test",
        activeEntities: ["A"],
        lastUserIntent: "test",
        updatedAt: new Date().toISOString(),
      }).success,
      true,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ISS-004 regression: parseMemoryExtractionResponse ingests top-level edges & action contract from prompts/memory-extractor.md", () => {
  // 1. Standard production format: `action` + top-level `edges`
  const prodJson = JSON.stringify({
    operations: [
      {
        action: "INVALIDATE",
        targetFactId: "fact_old_1",
        reason: "旧域名已停用",
      },
      {
        action: "ADD",
        fact: "主力网关已切换为 demo-next.example，归属基础设施项目组。",
        category: "asset",
        entities: ["demo-next.example", "基础设施项目组"],
        projectKey: "infra-studio",
        confidence: 0.96,
        reason: "用户明确切换域名",
      },
    ],
    edges: [
      {
        fromEntity: "demo-old.example",
        relation: "replaced_by",
        toEntity: "demo-next.example",
      },
      {
        fromEntity: "demo-next.example",
        relation: "handled_by",
        toEntity: "基础设施项目组",
        projectKey: "infra-studio",
      },
    ],
  });

  const ops = parseMemoryExtractionResponse(prodJson);
  assert.equal(ops.length, 2);
  assert.equal(ops[0].op, "INVALIDATE");
  assert.equal(ops[1].op, "ADD");
  assert.equal(ops[0].edges?.length, 2);

  const nowIso = new Date().toISOString();
  const graph: MemoryGraphFile = {
    version: 1,
    facts: [
      {
        id: "fact_old_1",
        fact: "旧网关域名为 demo-old.example",
        category: "asset",
        entities: ["demo-old.example"],
        confidence: 0.9,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    edges: [],
  };

  const summary = applyMemoryReconciliationInPlace(graph, ops, { nowIso });
  assert.equal(summary.invalidated, 1);
  assert.equal(summary.added, 1);
  assert.equal(summary.edgesUpserted, 2);
  assert.equal(graph.edges.length, 2);
  assert.ok(
    graph.edges.some(
      (e) => e.fromEntity === "demo-next.example" && e.relation === "handled_by" && e.projectKey === "infra-studio",
    ),
  );

  // Verify 1-hop graph expansion immediately resolves projectKey from top-level ingested edge
  const recall = searchMemoryGraph(graph, "demo-next.example 状态怎么样");
  assert.ok(recall.inferredProjectKeys.includes("infra-studio"));
  assert.ok(recall.edges.some((e) => e.relation === "handled_by"));

  // 2. Pure NOOP response must discard any stray top-level edges
  const noopOps = parseMemoryExtractionResponse(
    JSON.stringify({
      operations: [{ action: "NOOP", reason: "纯寒暄" }],
      edges: [{ fromEntity: "A", relation: "uses", toEntity: "B" }],
    }),
  );
  assert.equal(noopOps.length, 1);
  assert.equal(noopOps[0].op, "NOOP");
  assert.equal(noopOps[0].edges, undefined);
});

test("T-044: standalone unrelated messages never inherit stale ActiveThreadContext or extend its TTL", () => {
  const baseMs = Date.parse("2026-11-30T08:00:00.000Z");
  const prevCtx = {
    topicSummary: "清理已解散的 legacy-demo 项目",
    activeEntities: ["legacy-demo", "/home/demo/Documents/legacy-demo"],
    activeProjectKey: "legacy-demo",
    lastUserIntent: "把 legacy-demo 彻底删除",
    updatedAt: new Date(baseMs).toISOString(),
  };

  const graph: MemoryGraphFile = {
    version: 1,
    facts: [],
    edges: [],
    activeContext: prevCtx,
  };

  // 1. Standalone new message without coreference or replyToText -> MUST NOT inherit legacy-demo
  const standalone = rewriteContextualIntent(graph, {
    text: "帮我订明天下午三点的机票提醒",
    nowMs: baseMs + 3 * 60 * 1000,
  });
  assert.equal(standalone.hasEllipsisOrReference, false);
  assert.equal(standalone.usedActiveContext, false);
  assert.equal(standalone.resolvedProjectKey, undefined);
  assert.deepEqual(standalone.resolvedEntities, []);
  assert.equal(standalone.rewrittenIntent, "帮我订明天下午三点的机票提醒");

  // 2. computeNextActiveThreadContext on unrelated standalone message -> MUST clear old activeProjectKey
  const nextAfterStandalone = computeNextActiveThreadContext(
    prevCtx,
    {
      userText: "帮我订明天下午三点的机票提醒",
      entities: standalone.resolvedEntities,
      projectKey: standalone.resolvedProjectKey,
      switchedTopic: standalone.switchedTopic,
    },
    baseMs + 3 * 60 * 1000,
  );
  assert.equal(nextAfterStandalone.activeProjectKey, undefined);
  assert.deepEqual(nextAfterStandalone.activeEntities, []);

  // 3. Message with explicit coreference ("继续/它") -> MUST still inherit activeContext
  const coref = rewriteContextualIntent(graph, {
    text: "继续检查一下它有没有残留",
    nowMs: baseMs + 3 * 60 * 1000,
  });
  assert.equal(coref.hasEllipsisOrReference, true);
  assert.equal(coref.usedActiveContext, true);
  assert.equal(coref.resolvedProjectKey, "legacy-demo");
  assert.ok(coref.rewrittenIntent.includes("legacy-demo"));

  // 4. Message with replyToText -> MUST still inherit activeContext
  const quoted = rewriteContextualIntent(graph, {
    text: "直接删掉吧",
    replyToText: "检测到 legacy-demo 还有历史配置",
    nowMs: baseMs + 3 * 60 * 1000,
  });
  assert.equal(quoted.hasEllipsisOrReference, true);
  assert.equal(quoted.usedActiveContext, true);
  assert.equal(quoted.resolvedProjectKey, "legacy-demo");
});

test("T-044: bootstrap parser & sanitizeProjectKey reject backticks, parentheticals, timezones, and config filenames", () => {
  assert.equal(sanitizeProjectKey("AlphaCommerce`（工作区"), "AlphaCommerce");
  assert.equal(sanitizeProjectKey("agent-company`"), "agent-company");
  assert.equal(sanitizeProjectKey("Shanghai"), undefined);
  assert.equal(sanitizeProjectKey("config.json`"), undefined);
  assert.equal(sanitizeProjectKey("schedules`"), undefined);

  const md = [
    "- 默认时区为 Asia/Shanghai，默认模型 `antigravity/gemini-4-carbon`，支持 BFMR/BG 对账。",
    "- 核心项目：`/home/demo/Documents/AlphaCommerce`（工作区 `wks_123`）负责自动化采购。",
    "- 配置文件位于 `/home/demo/.paseo/plugin-settings/paseo-bot/config.json`。",
  ].join("\n");

  const { facts, edges } = parseMemoryMarkdownToBootstrapItems(md);
  assert.equal(facts.length, 3);
  // Timezone/model/acronym slashes must NOT produce Shanghai / gemini-4-carbon / BG projectKey
  assert.equal(facts[0].projectKey, undefined);
  // Backtick + Chinese parenthetical note must be cleanly stripped to "AlphaCommerce"
  assert.equal(facts[1].projectKey, "AlphaCommerce");
  // Config filename must NOT become a projectKey
  assert.equal(facts[2].projectKey, undefined);
  assert.ok(edges.every((e) => e.projectKey !== "Shanghai" && !/[`（(]/.test(e.projectKey ?? "")));
});
