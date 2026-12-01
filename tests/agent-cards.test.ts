import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AGENT_CARD_HIGH_CONFIDENCE,
  AGENT_CARD_LOW_CONFIDENCE,
  AGENT_CARD_MIN_MARGIN,
  AgentCardRegistry,
  buildAgentCardGrayZonePrompt,
  parseAgentCardGrayZoneDecision,
  resolveAgentCardRouting,
  scoreAgentCards,
  type LoadedAgentCard,
} from "../server/agent-cards.ts";
import { classifyMessageTier } from "../server/router.ts";

async function writeCard(wsDir: string, card: Record<string, unknown>): Promise<string> {
  const companyDir = path.join(wsDir, ".company");
  await fs.mkdir(companyDir, { recursive: true });
  const cardPath = path.join(companyDir, "agent-card.json");
  await fs.writeFile(cardPath, JSON.stringify(card, null, 2), "utf8");
  return cardPath;
}

test("T-038: AgentCardRegistry dynamically discovers cards, skips legacy workspaces, and hot-reloads on mtime change", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t038-cards-"));
  try {
    const wsA = path.join(tmpDir, "travel-studio");
    const wsLegacy = path.join(tmpDir, "legacy-no-card");
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsLegacy, { recursive: true });

    const cardPath = await writeCard(wsA, {
      version: 1,
      company: "星途差旅管家工作室",
      summary: "信用卡权益、机场贵宾厅与里程策略",
      tags: ["信用卡", "PP卡", "机场贵宾厅"],
      utterances: ["明年用什么PP卡划算"],
      negativeTags: ["插件开发"],
    });

    const registry = new AgentCardRegistry();
    const first = await registry.discover([wsA, wsLegacy]);
    assert.equal(first.length, 1);
    assert.equal(first[0].card.company, "星途差旅管家工作室");
    assert.deepEqual(first[0].card.tags, ["信用卡", "PP卡", "机场贵宾厅"]);

    // Second discover hits mtime cache cleanly
    const cached = await registry.discover([wsA, wsLegacy]);
    assert.equal(cached[0], first[0]);

    // Update card file with newer mtime -> hot-reloads new tags automatically
    await new Promise((r) => setTimeout(r, 25));
    await writeCard(wsA, {
      version: 1,
      company: "星途差旅管家工作室",
      summary: "信用卡权益、机场贵宾厅与里程策略",
      tags: ["信用卡", "PP卡", "机场贵宾厅", "龙腾权益"],
      utterances: ["明年用什么PP卡划算"],
      negativeTags: ["插件开发"],
    });
    // Explicitly bump mtime to guarantee filesystem granularity detects update
    const future = new Date(Date.now() + 2000);
    await fs.utimes(cardPath, future, future);

    const reloaded = await registry.discover([wsA, wsLegacy]);
    assert.equal(reloaded.length, 1);
    assert.ok(reloaded[0].card.tags.includes("龙腾权益"));
    assert.notEqual(reloaded[0], first[0]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-038: Stage 1 L0 routes high-confidence queries directly without calling L1 judge", async () => {
  const cards: LoadedAgentCard[] = [
    {
      cwd: "/tmp/travel-studio",
      cardPath: "/tmp/travel-studio/.company/agent-card.json",
      mtimeMs: 1,
      card: {
        version: 1,
        company: "星途差旅管家工作室",
        summary: "个人信用卡权益、返现积分、机场贵宾厅与航司里程规划",
        tags: ["信用卡", "PP卡", "Priority Pass", "龙腾", "机场贵宾厅", "返现"],
        utterances: ["明年用什么PP卡划算", "机场休息室带人权益怎么选"],
        negativeTags: ["插件开发", "群聊机器人"],
      },
    },
    {
      cwd: "/tmp/plugin-studio",
      cardPath: "/tmp/plugin-studio/.company/agent-card.json",
      mtimeMs: 1,
      card: {
        version: 1,
        company: "桌面插件工作室",
        summary: "桌面插件前端单流气泡与后端分流引擎研发",
        tags: ["插件开发", "分流引擎", "气泡前端"],
        utterances: ["优化插件启动性能", "修复输入框焦点样式"],
        negativeTags: ["信用卡", "PP卡"],
      },
    },
  ];

  let l1Calls = 0;
  const result = await resolveAgentCardRouting({
    query: "明年用什么PP卡进机场贵宾厅比较划算？",
    cards,
    memoryGraphProjectKeys: ["travel-studio"],
    grayZoneJudge: async () => {
      l1Calls += 1;
      return "";
    },
  });

  assert.equal(result.decision, "route");
  assert.equal(result.stage, "L0");
  assert.equal(result.targetCwd, "/tmp/travel-studio");
  assert.ok(result.confidence >= AGENT_CARD_HIGH_CONFIDENCE);
  assert.ok(result.margin >= AGENT_CARD_MIN_MARGIN);
  assert.equal(l1Calls, 0);

  // Router integrates high-confidence agentCardTargetCwd into L2 handoff tier
  const tierDecision = classifyMessageTier({
    text: "明年用什么PP卡进机场贵宾厅比较划算？",
    agentCardTargetCwd: result.targetCwd,
  });
  assert.equal(tierDecision.tier, "L2");
  assert.equal(tierDecision.reason, "tool_or_workspace_action");
});

test("T-038: negativeTags enforce hard disambiguation penalty and prevent misrouting", () => {
  const cards: LoadedAgentCard[] = [
    {
      cwd: "/tmp/travel-studio",
      cardPath: "/tmp/travel-studio/.company/agent-card.json",
      mtimeMs: 1,
      card: {
        version: 1,
        company: "星途差旅管家工作室",
        summary: "信用卡权益与机场贵宾厅规划",
        tags: ["信用卡", "PP卡", "权益"],
        utterances: ["推荐一张返现信用卡"],
        negativeTags: ["插件开发", "单测"],
      },
    },
    {
      cwd: "/tmp/plugin-studio",
      cardPath: "/tmp/plugin-studio/.company/agent-card.json",
      mtimeMs: 1,
      card: {
        version: 1,
        company: "桌面插件工作室",
        summary: "插件开发与单测回归维护",
        tags: ["插件开发", "单测", "路由引擎"],
        utterances: ["给插件开发补充单测"],
        negativeTags: ["机场贵宾厅"],
      },
    },
  ];

  const scored = scoreAgentCards({
    query: "帮我给插件开发补一下信用卡名片路由的单测",
    cards,
  });

  const travelCand = scored.candidates.find((c) => c.cwd === "/tmp/travel-studio");
  const pluginCand = scored.candidates.find((c) => c.cwd === "/tmp/plugin-studio");
  assert.ok(travelCand && pluginCand);
  assert.ok(travelCand.negativeHits.includes("插件开发"));
  assert.ok(travelCand.negativePenalty > 0);
  assert.ok(pluginCand.score > travelCand.score);
  assert.equal(scored.top1?.cwd, "/tmp/plugin-studio");
});

test("T-038: gray-zone conservative Stage 2 L1 judge falls back to general when confidence < 0.80 or uncertain", async () => {
  const cards: LoadedAgentCard[] = [
    {
      cwd: "/tmp/travel-studio",
      cardPath: "/tmp/travel-studio/.company/agent-card.json",
      mtimeMs: 1,
      card: {
        version: 1,
        company: "星途差旅管家工作室",
        summary: "积分与会员策略规划",
        tags: ["积分", "里程"],
        utterances: ["积分怎么兑换机票最划算"],
        negativeTags: [],
      },
    },
    {
      cwd: "/tmp/retail-studio",
      cardPath: "/tmp/retail-studio/.company/agent-card.json",
      mtimeMs: 1,
      card: {
        version: 1,
        company: "电商自动化工作室",
        summary: "海外电商积分与返利下单自动化",
        tags: ["积分", "返利"],
        utterances: ["下单返利积分怎么对账"],
        negativeTags: [],
      },
    },
  ];

  // Ambiguous query touching shared tag "积分" -> hits gray zone (small margin or mid score)
  const stage1 = scoreAgentCards({ query: "最近这批积分怎么处理比较好", cards });
  assert.equal(stage1.action, "gray_zone");

  const prompt = buildAgentCardGrayZonePrompt("最近这批积分怎么处理比较好", stage1.candidates);
  assert.ok(prompt.includes("星途差旅管家工作室"));
  assert.ok(prompt.includes("电商自动化工作室"));

  // Case A: L1 returns route with confidence 0.68 (< 0.80) -> MUST fall back to general!
  const lowConfRes = await resolveAgentCardRouting({
    query: "最近这批积分怎么处理比较好",
    cards,
    grayZoneJudge: async () =>
      JSON.stringify({
        decision: "route",
        targetCwd: "/tmp/travel-studio",
        confidence: 0.68,
        reason: "有点像但不确定",
      }),
  });
  assert.equal(lowConfRes.decision, "general");
  assert.equal(lowConfRes.stage, "L1");

  // Case B: L1 returns route with confidence 0.90 but hallucinated path not in Top-3 -> MUST fall back to general!
  const invalidTarget = parseAgentCardGrayZoneDecision(
    JSON.stringify({
      decision: "route",
      targetCwd: "/tmp/unknown-workspace",
      confidence: 0.95,
      reason: "hallucinated",
    }),
    stage1.candidates,
  );
  assert.equal(invalidTarget.decision, "general");

  // Case C: L1 returns route with confidence 0.88 (>= 0.80) and valid Top-3 target -> routes cleanly
  const highConfRes = await resolveAgentCardRouting({
    query: "最近这批积分怎么处理比较好",
    cards,
    grayZoneJudge: async () =>
      JSON.stringify({
        decision: "route",
        targetCwd: "/tmp/travel-studio",
        confidence: 0.88,
        reason: "明确指向航司里程积分策略",
      }),
  });
  assert.equal(highConfRes.decision, "route");
  assert.equal(highConfRes.stage, "L1");
  assert.equal(highConfRes.targetCwd, "/tmp/travel-studio");
});

test("T-038: casual chitchat and general questions fall back to general agent at L0 (0 L1 judge calls)", async () => {
  const cards: LoadedAgentCard[] = [
    {
      cwd: "/tmp/travel-studio",
      cardPath: "/tmp/travel-studio/.company/agent-card.json",
      mtimeMs: 1,
      card: {
        version: 1,
        company: "星途差旅管家工作室",
        summary: "信用卡权益与机场贵宾厅规划",
        tags: ["信用卡", "PP卡", "机场贵宾厅"],
        utterances: ["明年用什么PP卡划算"],
        negativeTags: [],
      },
    },
  ];

  let l1Calls = 0;
  const result = await resolveAgentCardRouting({
    query: "今天上海天气怎么样，晚饭吃点什么好？",
    cards,
    grayZoneJudge: async () => {
      l1Calls += 1;
      return "";
    },
  });

  assert.equal(result.decision, "general");
  assert.equal(result.stage, "L0");
  assert.ok(result.confidence < AGENT_CARD_LOW_CONFIDENCE);
  assert.equal(l1Calls, 0);

  // Without agentCardTargetCwd, casual chat stays in fast L1 concierge
  const tierDecision = classifyMessageTier({
    text: "今天上海天气怎么样，晚饭吃点什么好？",
  });
  assert.equal(tierDecision.tier, "L1");
  assert.equal(tierDecision.reason, "casual_chat_or_qa");
});
