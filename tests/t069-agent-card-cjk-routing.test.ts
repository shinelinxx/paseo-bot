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
  canonicalizePath,
  resolveAgentCardRouting,
  scoreAgentCards,
  type LoadedAgentCard,
} from "../server/agent-cards.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { pickBestCompanyCoordinatorCandidate } from "../server/intent.ts";
import { classifyMessageTier } from "../server/router.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

async function writeCard(wsDir: string, card: Record<string, unknown>): Promise<string> {
  const companyDir = path.join(wsDir, ".company");
  await fs.mkdir(companyDir, { recursive: true });
  const cardPath = path.join(companyDir, "agent-card.json");
  await fs.writeFile(cardPath, JSON.stringify(card, null, 2), "utf8");
  return cardPath;
}

test("T-069: CJK-embedded Latin project query routes directly at L0 while preserving conservative fallbacks", async () => {
  const cards: LoadedAgentCard[] = [
    {
      cwd: "/tmp/demo-acmegw",
      cardPath: "/tmp/demo-acmegw/.company/agent-card.json",
      mtimeMs: 1,
      card: {
        version: 1,
        company: "AcmeGW 网关研发组 · AcmeGW-Core",
        summary: "维护 Playwright 版网关自动认证与会话维护镜像，跟进上游版本升级与现网稳定性优化。",
        tags: ["AcmeGW", "网关研发组", "Client Portal Gateway", "Playwright认证", "acmegw镜像"],
        utterances: [
          "升级 acmegw 的网关版本",
          "看看 acmegw 容器日志有什么 bug",
          "同步上游 acmegw 最新改进",
        ],
        negativeTags: ["天气查询", "闲聊解闷", "富途", "多空对冲", "持仓组合"],
      },
    },
    {
      cwd: "/tmp/demo-chatops",
      cardPath: "/tmp/demo-chatops/.company/agent-card.json",
      mtimeMs: 1,
      card: {
        version: 1,
        company: "社群伴侣研发组 · ChatCompanion",
        summary: "群聊互动机器人与持仓组合查询服务",
        tags: ["群聊机器人", "多空对冲", "持仓组合"],
        utterances: ["查一下今天多空对冲持仓组合收益"],
        negativeTags: ["AcmeGW", "Playwright认证"],
      },
    },
  ];

  // 1. Exact reproduction query with CJK-embedded Latin tokens without spaces
  let l1Calls = 0;
  const routeRes = await resolveAgentCardRouting({
    query: "研究一下acmegw可能脱离掉浏览器和playwright仅仅使用账号密码和2步验证就做完登录吗",
    cards,
    grayZoneJudge: async () => {
      l1Calls += 1;
      return "";
    },
  });
  assert.equal(routeRes.decision, "route");
  assert.equal(routeRes.stage, "L0");
  assert.equal(routeRes.targetCwd, "/tmp/demo-acmegw");
  assert.ok(routeRes.confidence >= AGENT_CARD_HIGH_CONFIDENCE);
  assert.ok(routeRes.margin >= AGENT_CARD_MIN_MARGIN);
  assert.equal(l1Calls, 0);

  // Router integrates high-confidence agentCardTargetCwd into L2 handoff
  const tier = classifyMessageTier({
    text: "研究一下acmegw可能脱离掉浏览器和playwright仅仅使用账号密码和2步验证就做完登录吗",
    agentCardTargetCwd: routeRes.targetCwd,
  });
  assert.equal(tier.tier, "L2");
  assert.equal(tier.reason, "tool_or_workspace_action");

  // 2. Conservative iron law: generic Playwright question without project name stays general
  const genericRes = await resolveAgentCardRouting({
    query: "playwright怎么写端到端单元测试",
    cards,
  });
  assert.equal(genericRes.decision, "general");
  assert.ok(genericRes.confidence < AGENT_CARD_LOW_CONFIDENCE);

  // 3. Conservative iron law: casual chitchat stays general
  const chatRes = await resolveAgentCardRouting({
    query: "今天天气怎么样，晚上吃什么好？",
    cards,
  });
  assert.equal(chatRes.decision, "general");
  assert.ok(chatRes.confidence < AGENT_CARD_LOW_CONFIDENCE);

  // 4. Conservative iron law: negativeTags prevent direct routing even if acmegw is mentioned
  const negScored = scoreAgentCards({
    query: "帮我看看量化持仓组合多空对冲和acmegw有什么区别",
    cards,
  });
  const acmegwCand = negScored.candidates.find((c) => c.cwd === "/tmp/demo-acmegw");
  assert.ok(acmegwCand);
  assert.ok(acmegwCand.negativeHits.length > 0);
  assert.ok(acmegwCand.negativePenalty > 0);
  assert.notEqual(negScored.action, "route_direct");
});

test("T-069: CJK-embedded directory basename boosts Chinese-only card without Latin substring false positives", () => {
  const cards: LoadedAgentCard[] = [
    {
      cwd: "/tmp/workspaces/nexusgw",
      cardPath: "/tmp/workspaces/nexusgw/.company/agent-card.json",
      mtimeMs: 1,
      card: {
        version: 1,
        company: "网关核心研发组",
        summary: "负责认证网关自动登录、会话保活与无头浏览器优化",
        tags: ["自动认证", "会话保活"],
        utterances: ["排查网关自动登录和无头浏览器异常"],
        negativeTags: ["天气查询"],
      },
    },
  ];

  // CJK-embedded exact basename matches via Latin boundary
  const hit = scoreAgentCards({
    query: "研究一下nexusgw能不能去掉无头浏览器自动登录",
    cards,
  });
  assert.equal(hit.action, "route_direct");
  assert.equal(hit.top1?.cwd, "/tmp/workspaces/nexusgw");
  assert.ok(hit.top1?.matchedTags.includes("nexusgw"));

  // Embedded inside a longer Latin identifier MUST NOT trigger basename boost
  const miss = scoreAgentCards({
    query: "研究一下mynexusgwtool的文档结构",
    cards,
  });
  assert.equal(miss.action, "fallback_general");
  assert.ok(!miss.top1?.matchedTags.includes("nexusgw"));
});

test("T-069: AgentCardRegistry deduplicates symlinks and case-variant paths so margin stays intact", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t069-dedupe-"));
  try {
    const realWs = path.join(tmpDir, "acmegw");
    const linkWs = path.join(tmpDir, "AcmeGW-link");
    await writeCard(realWs, {
      version: 1,
      company: "AcmeGW 网关研发组 · AcmeGW-Core",
      summary: "维护 Playwright 版网关自动认证镜像",
      tags: ["AcmeGW", "Playwright认证", "acmegw镜像"],
      utterances: ["升级 acmegw 的网关版本"],
      negativeTags: ["天气查询"],
    });
    await fs.symlink(realWs, linkWs, "dir");

    // Also include uppercase sibling path when running on case-insensitive FS (e.g. macOS APFS)
    const upperVariant = path.join(tmpDir, "AcmeGW");
    const candidateCwds = [realWs, linkWs, upperVariant];

    const registry = new AgentCardRegistry();
    const discovered = await registry.discover(candidateCwds);
    assert.equal(discovered.length, 1, "Duplicate symlink/case-variant paths must collapse to 1 card");

    const canonicalReal = await canonicalizePath(realWs);
    assert.equal(discovered[0].cwd, canonicalReal);

    const scored = scoreAgentCards({
      query: "研究一下acmegw可能脱离掉浏览器和playwright仅仅使用账号密码和2步验证就做完登录吗",
      cards: discovered,
    });
    assert.equal(scored.action, "route_direct");
    assert.ok(scored.margin >= AGENT_CARD_MIN_MARGIN);

    // Coordinator candidate matching also unifies symlink / case-variant cwd
    const picked = pickBestCompanyCoordinatorCandidate({
      targetCwd: linkWs,
      candidates: [
        {
          id: "coord-acmegw-1",
          title: "项目负责人",
          cwd: realWs,
          updatedAtMs: Date.now(),
          labels: { company: "AcmeGW-Core", role: "lead" },
        },
      ],
      hasCompanyDir: true,
    });
    assert.equal(picked?.id, "coord-acmegw-1");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-069: BotEngine discovers >10 workspaces without truncating the 11th workspace's agent card", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t069-engine-"));
  try {
    const homeDir = path.join(tmpDir, "bot-home");
    await fs.mkdir(homeDir, { recursive: true });

    // Create 11 workspaces so the target `acmegw` workspace sits beyond the old 8/10 caps
    const wsEntries: Array<{
      id: string;
      projectRootPath: string;
      projectDisplayName: string;
    }> = [];
    for (let i = 0; i < 10; i += 1) {
      const wsDir = path.join(tmpDir, `ws-other-${i}`);
      await fs.mkdir(wsDir, { recursive: true });
      wsEntries.push({
        id: `wks_other_${i}`,
        projectRootPath: wsDir,
        projectDisplayName: `Other Workspace ${i}`,
      });
    }
    const acmegwDir = path.join(tmpDir, "acmegw");
    await writeCard(acmegwDir, {
      version: 1,
      company: "AcmeGW 网关研发组 · AcmeGW-Core",
      summary: "维护 Playwright 版网关自动认证与会话维护镜像",
      tags: ["AcmeGW", "网关研发组", "Playwright认证", "acmegw镜像"],
      utterances: ["升级 acmegw 网关版本", "看看 acmegw 容器日志"],
      negativeTags: ["天气查询"],
    });
    const canonicalIbeamDir = await canonicalizePath(acmegwDir);
    await fs.writeFile(
      path.join(acmegwDir, ".company", "roster.md"),
      "| 项目负责人（总控） | `model` | `accept-edits` | `3bcbf7db-4ea6-4853-bc54-88e2dba32d02` | `.company/roles/lead.md` | 总控 | 在线 |\n",
      "utf8",
    );
    wsEntries.push({
      id: "wks_acmegw_11",
      projectRootPath: acmegwDir,
      projectDisplayName: "AcmeGW 网关研发组 · AcmeGW-Core",
    });

    const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
    const mockPaseo = {
      workspaces: {
        list: async () => ({ entries: wsEntries }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "3bcbf7db-4ea6-4853-bc54-88e2dba32d02",
                cwd: canonicalIbeamDir,
                workspaceId: "wks_acmegw_11",
                title: "项目负责人",
                status: "idle",
                background: false,
                labels: { company: "AcmeGW 网关研发组 · AcmeGW-Core", role: "lead" },
              },
            },
          ],
        }),
        ref: (agentId: string) => ({
          refresh: async () => ({
            agent: {
              id: agentId,
              cwd: canonicalIbeamDir,
              workspaceId: "wks_acmegw_11",
              title: "项目负责人",
              status: "idle",
              background: false,
              labels: { company: "AcmeGW 网关研发组 · AcmeGW-Core", role: "lead" },
            },
          }),
          send: async (prompt: string) => {
            sentPrompts.push({ agentId, prompt });
          },
        }),
      },
      logger: {
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
    };

    const dataDir = path.join(tmpDir, "data");
    const store = new BotStateStore(dataDir);
    await store.load();
    const settings = {
      ...DEFAULT_BOT_SETTINGS,
      homeCwd: homeDir,
      memoryFilePath: path.join(dataDir, "MEMORY.md"),
      proactiveEnabled: false,
      channelBridgeEnabled: false,
    };

    const engine = new ProactiveEngine({
      store,
      bridgeHeartbeatMs: 0,
    });
    const engineAny = engine as unknown as {
      paseo: unknown;
      settings: typeof settings;
    };
    engineAny.paseo = mockPaseo;
    engineAny.settings = settings;

    const res = await engine.sendChatMessage({
      text: "研究一下acmegw可能脱离掉浏览器和playwright仅仅使用账号密码和2步验证就做完登录吗",
    });

    assert.equal(res.tier, "L0");
    assert.equal(res.agentId, "3bcbf7db-4ea6-4853-bc54-88e2dba32d02");
    assert.equal(sentPrompts.length, 1);
    assert.equal(sentPrompts[0].agentId, "3bcbf7db-4ea6-4853-bc54-88e2dba32d02");
    assert.ok(sentPrompts[0].prompt.includes("研究一下acmegw可能脱离掉浏览器和playwright"));
    await engine.stop();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
