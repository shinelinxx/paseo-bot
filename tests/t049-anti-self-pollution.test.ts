import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  resolveAgentCardRouting,
  type LoadedAgentCard,
} from "../server/agent-cards.ts";
import { ProactiveEngine } from "../server/engine.ts";
import {
  buildRecentConversationContext,
  rewriteContextualIntent,
  searchMemoryGraph,
  stripSystemIntentSuffix,
  type MemoryGraphFile,
} from "../server/memory-graph.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-049: generic follow-up after live Gmail OAuth reply never gets hijacked by stale travel-concierge memory or misrouted", async () => {
  const baseMs = Date.parse("2026-11-30T00:24:00.000Z"); // 08:24 CST
  const oneMinAgoIso = new Date(baseMs - 60_000).toISOString(); // 08:23 CST
  const tenMinAgoIso = new Date(baseMs - 10 * 60_000).toISOString();

  // Graph with travel-concierge facts containing generic words ("方式"/"链接") AND stale activeContext stuck on travel-concierge
  const graph: MemoryGraphFile = {
    version: 1,
    facts: [
      {
        id: "fact_pp_card",
        fact: "差旅礼遇管家（travel-concierge）负责 PP卡、Priority Pass、龙腾贵宾厅、信用卡里程和酒店会籍等出行权益方式查询链接。",
        category: "project",
        entities: ["PP卡", "Priority Pass", "信用卡", "travel-concierge"],
        projectKey: "travel-concierge",
        confidence: 0.95,
        createdAt: tenMinAgoIso,
        updatedAt: tenMinAgoIso,
      },
    ],
    edges: [
      {
        id: "edge_pp",
        fromEntity: "PP卡",
        relation: "handled_by",
        toEntity: "travel-concierge",
        projectKey: "travel-concierge",
        updatedAt: tenMinAgoIso,
      },
    ],
    activeContext: {
      topicSummary: "询问明年用什么 PP 卡比较划算",
      activeEntities: ["PP卡", "travel-concierge"],
      activeProjectKey: "travel-concierge",
      lastUserIntent: "明年用什么 PP 卡",
      updatedAt: tenMinAgoIso,
    },
  };

  const userQuery = "有没有什么链接的方式，我不想开电脑";

  // 1. searchMemoryGraph hard confidence gate: generic words ("链接"/"方式"/"电脑") MUST NOT emit inferredProjectKeys or PP卡
  const search = searchMemoryGraph(graph, userQuery, { nowMs: baseMs });
  assert.equal(search.hasStrongDomainMatch, false);
  assert.deepEqual(search.inferredProjectKeys, []);
  assert.deepEqual(search.matchedEntities, []);

  // 2. rewriteContextualIntent with recent (<=5min) Gmail OAuth assistant reply:
  //    MUST prioritize live dialogue, MUST NOT append "（关联对象：PP卡；所属项目：travel-concierge）"
  const rewrite = rewriteContextualIntent(graph, {
    text: userQuery,
    recentAssistantReply: {
      text: "Gmail OAuth 目前在后台沙箱还没完成授权，需要在电脑终端执行一次授权登录。",
      createdAt: oneMinAgoIso,
    },
    nowMs: baseMs,
  });
  assert.equal(rewrite.prioritizedRecentDialogue, true);
  assert.equal(rewrite.usedActiveContext, false);
  assert.equal(rewrite.hasStrongDomainMatch, false);
  assert.equal(rewrite.resolvedProjectKey, undefined);
  assert.deepEqual(rewrite.resolvedEntities, []);
  assert.equal(rewrite.rewrittenIntent, userQuery);
  assert.ok(!rewrite.rewrittenIntent.includes("PP卡"));
  assert.ok(!rewrite.rewrittenIntent.includes("travel-concierge"));

  // 3. Agent Card routing with clean user query + no weak memory boost -> MUST fall back to general (NEVER route to travel-concierge)
  const travelConciergeCard: LoadedAgentCard = {
    cwd: "/tmp/travel-concierge",
    cardPath: "/tmp/travel-concierge/.company/agent-card.json",
    mtimeMs: baseMs,
    card: {
      version: 1,
      company: "差旅礼遇管家",
      summary: "负责 PP卡、Priority Pass、龙腾贵宾厅、信用卡权益、酒店会籍与里程规划",
      tags: ["PP卡", "Priority Pass", "龙腾", "贵宾厅", "信用卡", "里程", "酒店会籍"],
      utterances: ["明年用什么 PP 卡", "帮我查一下信用卡年费和权益", "龙腾贵宾厅怎么用"],
      negativeTags: ["Gmail", "OAuth", "授权链接", "电脑终端"],
    },
  };

  const routeRes = await resolveAgentCardRouting({
    query: userQuery,
    cards: [travelConciergeCard],
    memoryGraphProjectKeys: rewrite.hasStrongDomainMatch && rewrite.resolvedProjectKey ? [rewrite.resolvedProjectKey] : [],
    memoryGraphEntities: rewrite.hasStrongDomainMatch ? rewrite.resolvedEntities : [],
  });
  assert.equal(routeRes.decision, "general");
  assert.equal(routeRes.targetCwd, undefined);

  // 4. Positive control: explicit PP卡 query STILL matches strongly and routes cleanly to travel-concierge
  const ppRewrite = rewriteContextualIntent(graph, {
    text: "明年用什么PP卡和信用卡贵宾厅比较划算",
    recentAssistantReply: {
      text: "Gmail OAuth 目前在后台沙箱还没完成授权，需要在电脑终端执行一次授权登录。",
      createdAt: oneMinAgoIso,
    },
    nowMs: baseMs,
  });
  assert.equal(ppRewrite.hasStrongDomainMatch, true);
  assert.equal(ppRewrite.resolvedProjectKey, "travel-concierge");
  // Even with strong match, hasRef === false MUST NOT append system suffix
  assert.equal(ppRewrite.rewrittenIntent, "明年用什么PP卡和信用卡贵宾厅比较划算");

  const ppRoute = await resolveAgentCardRouting({
    query: ppRewrite.originalText,
    cards: [travelConciergeCard],
    memoryGraphProjectKeys: ppRewrite.resolvedProjectKey ? [ppRewrite.resolvedProjectKey] : [],
    memoryGraphEntities: ppRewrite.resolvedEntities,
  });
  assert.equal(ppRoute.decision, "route");
  assert.equal(ppRoute.targetCwd, "/tmp/travel-concierge");

  // 5. stripSystemIntentSuffix utility cleanly strips legacy annotation suffixes
  assert.equal(
    stripSystemIntentSuffix("有没有什么链接的方式（关联对象：PP卡；所属项目：travel-concierge）"),
    "有没有什么链接的方式",
  );
});

test("T-049 supplement: buildRecentConversationContext filters acks, pins quoted msg, preserves 400-char diagnosis, and feeds L0 handoff", async () => {
  const nowMs = Date.parse("2026-11-30T00:30:00.000Z");
  const longDiagnosis =
    "已完成全链路诊断：1）本地 Gmail OAuth 受限于沙箱未完成交互式登录，CLI 返回 invalid_grant；2）QQ 邮箱 IMAP 授权码有效且游标基线已建立；3）如不想开电脑，可通过远端 OAuth 回调链接或将重要账单自动转发至 QQ 邮箱作为免授权替代方案，整个链路实测延迟 120ms，无需改动任何本地凭据文件。";
  assert.ok(longDiagnosis.length > 130);

  const block = buildRecentConversationContext(
    [
      {
        id: "m_old_quoted",
        createdAt: new Date(nowMs - 30 * 60_000).toISOString(), // 30m ago, but explicitly quoted!
        role: "assistant",
        kind: "proactive",
        status: "done",
        text: "早间账单提醒：有一笔域名续费即将到期。",
      },
      {
        id: "m_stale_ignored",
        createdAt: new Date(nowMs - 20 * 60_000).toISOString(), // >10m and not quoted -> dropped
        role: "user",
        kind: "chat",
        status: "done",
        text: "二十分钟前的陈旧无关对话",
      },
      {
        id: "m_ack_filtered",
        createdAt: new Date(nowMs - 2 * 60_000).toISOString(),
        role: "assistant",
        kind: "ack",
        status: "done",
        text: "收到，我先帮你查一下…",
      },
      {
        id: "m_recent_user",
        createdAt: new Date(nowMs - 2 * 60_000).toISOString(),
        role: "user",
        kind: "chat",
        status: "done",
        text: "帮我看看 Gmail 为什么没开启",
      },
      {
        id: "m_recent_diag",
        createdAt: new Date(nowMs - 60_000).toISOString(),
        role: "assistant",
        kind: "chat",
        status: "done",
        text: longDiagnosis,
      },
    ],
    {
      replyToMessageId: "m_old_quoted",
      nowMs,
    },
  );

  assert.ok(block.startsWith("[最近对话上下文]\n"));
  assert.ok(!block.includes("收到，我先帮你查一下"), "ack placeholder must be filtered");
  assert.ok(!block.includes("二十分钟前的陈旧无关对话"), "stale unquoted message >10m must be dropped");
  // Quoted message pinned at top
  const firstEntryLine = block.split("\n")[1] ?? "";
  assert.ok(firstEntryLine.includes("引用消息") && firstEntryLine.includes("域名续费即将到期"));
  // Full 400-char diagnosis preserved without 180-char clipping
  assert.ok(block.includes("无需改动任何本地凭据文件"), "Long diagnosis must not be truncated at 180 chars");
  assert.ok(block.length <= 1200, `Expected <=1200 chars, got ${block.length}`);

  // End-to-end L0 coordinator handoff carries [最近对话上下文]
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t049-ctx-"));
  const projDir = path.join(tmpDir, "demo-studio");
  await fs.mkdir(path.join(projDir, ".company"), { recursive: true });
  await fs.writeFile(
    path.join(projDir, ".company", "roster.md"),
    "| **项目负责人** | `antigravity/gemini-4-neon` | `accept-edits` | `lead_demo_t049` | `.company/roles/lead.md` | 在线 |\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(projDir, ".company", "agent-card.json"),
    JSON.stringify({
      version: 1,
      company: "演示项目组",
      summary: "负责演示项目与自动化脚本维护",
      tags: ["demo-studio", "演示项目"],
      utterances: ["帮我修一下演示项目的构建脚本"],
      negativeTags: [],
    }),
    "utf8",
  );

  const sentPrompts: string[] = [];
  await fs.writeFile(
    path.join(tmpDir, "MEMORY.md"),
    `- 演示项目组：\`${projDir}\`（demo-studio）负责演示项目与自动化脚本维护\n`,
    "utf8",
  );
  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store });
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
            webhookEnabled: false,
            desktopNotify: false,
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

    // Seed a recent diagnosis turn in chat history
    await store.mutate((draft) => {
      draft.messages.push({
        id: "m_seed_diag",
        createdAt: new Date().toISOString(),
        role: "assistant",
        kind: "chat",
        text: longDiagnosis,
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
          workspaces: [{ id: "wks_demo", cwd: projDir, title: "演示项目组" }],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "lead_demo_t049",
                title: "项目负责人",
                cwd: projDir,
                workspaceId: "wks_demo",
                status: "idle",
                labels: { company: "演示项目组", role: "lead" },
              },
            },
          ],
        }),
        ref: () => ({
          current: () => ({
            id: "lead_demo_t049",
            title: "项目负责人",
            cwd: projDir,
            workspaceId: "wks_demo",
            status: "idle",
          }),
          refresh: async () => ({
            agent: {
              id: "lead_demo_t049",
              title: "项目负责人",
              cwd: projDir,
              workspaceId: "wks_demo",
              status: "idle",
            },
          }),
          send: async (text: string) => {
            sentPrompts.push(text);
          },
        }),
      },
    } as unknown as PaseoApi);

    await engine.sendChatMessage({ text: "让 demo-studio 演示项目顺手修一下这个配置" });
    assert.equal(sentPrompts.length, 1);
    assert.ok(sentPrompts[0].includes("[最近对话上下文]"), `Missing context block: ${sentPrompts[0]}`);
    assert.ok(sentPrompts[0].includes("无需改动任何本地凭据文件"), `Missing recent diagnosis: ${sentPrompts[0]}`);
    assert.ok(sentPrompts[0].includes("[当前用户指令]\n让 demo-studio 演示项目顺手修一下这个配置"));
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
