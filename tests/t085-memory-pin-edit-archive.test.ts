import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProactiveEngine } from "../server/engine.ts";
import { MemoryGraphStore, searchMemoryGraph } from "../server/memory-graph.ts";
import { BotStateStore } from "../server/storage.ts";
import {
  ListMemoryFactsOutputSchema,
  MemoryFactSchema,
  UpdateMemoryFactOutputSchema,
} from "../shared/contracts.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-085: Legacy memory-graph.json without pinned/archivedAt loads losslessly with pinned=false", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t085-legacy-"));
  try {
    const graphPath = path.join(tmpDir, "memory-graph.json");
    const legacy = {
      version: 1,
      facts: [
        {
          id: "fact_legacy_1",
          fact: "默认回复风格简短直接，不超过三句话",
          category: "preference",
          entities: ["回复风格"],
          confidence: 0.9,
          createdAt: "2026-11-29T00:00:00.000Z",
          updatedAt: "2026-11-29T00:00:00.000Z",
        },
      ],
      edges: [],
    };
    await fs.writeFile(graphPath, JSON.stringify(legacy, null, 2), "utf8");

    const store = new MemoryGraphStore(graphPath);
    const loaded = await store.load();
    assert.equal(loaded.facts.length, 1);
    assert.equal(loaded.facts[0].id, "fact_legacy_1");
    assert.equal(loaded.facts[0].pinned, false);
    assert.equal(loaded.facts[0].archivedAt, undefined);
    assert.equal(MemoryFactSchema.safeParse(loaded.facts[0]).success, true);

    const listed = await store.listFacts();
    assert.equal(listed.facts.length, 1);
    assert.equal(listed.archivedCount, 0);
    assert.equal(ListMemoryFactsOutputSchema.safeParse(listed).success, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-085: updateFact supports pin/unpin, inline content+category edit with entity re-index, and soft archive/restore", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t085-crud-"));
  try {
    const graphPath = path.join(tmpDir, "memory-graph.json");
    const store = new MemoryGraphStore(graphPath);
    await store.applyReconciliation(
      [
        {
          op: "ADD",
          fact: "主用域名为 `old-domain.example.com`",
          category: "asset",
          entities: ["old-domain.example.com"],
        },
        {
          op: "ADD",
          fact: "晚上十一点半后开启免打扰模式",
          category: "preference",
          entities: ["免打扰"],
        },
      ],
      { nowIso: "2026-12-07T01:00:00.000Z" },
    );

    const initial = await store.listFacts();
    assert.equal(initial.facts.length, 2);
    assert.equal(initial.archivedCount, 0);
    const domainFact = initial.facts.find((f) => f.fact.includes("old-domain"))!;
    const prefFact = initial.facts.find((f) => f.fact.includes("免打扰"))!;

    // 1. Pin older fact -> sorts first in listFacts
    const pinRes = await store.updateFact({
      id: domainFact.id,
      pinned: true,
      nowIso: "2026-12-07T01:05:00.000Z",
    });
    assert.equal(pinRes.ok, true);
    assert.equal(pinRes.fact?.id, domainFact.id);
    assert.equal(pinRes.fact?.pinned, true);
    assert.equal(pinRes.total, 2);
    assert.equal(pinRes.archivedCount, 0);
    assert.equal(UpdateMemoryFactOutputSchema.safeParse(pinRes).success, true);

    // Even if prefFact gets updated later, pinned domainFact stays first
    await store.updateFact({
      id: prefFact.id,
      content: "每天 23:30 后自动进入免打扰",
      nowIso: "2026-12-07T01:10:00.000Z",
    });
    const afterPinList = await store.listFacts();
    assert.equal(afterPinList.facts[0].id, domainFact.id);
    assert.equal(afterPinList.facts[0].pinned, true);

    // 2. Edit content & category -> preserves id and re-extracts entities
    const editRes = await store.updateFact({
      id: domainFact.id,
      content: "主用域名已切换为 `new-site.example.org`",
      category: "project",
      nowIso: "2026-12-07T01:15:00.000Z",
    });
    assert.equal(editRes.ok, true);
    assert.equal(editRes.fact?.id, domainFact.id);
    assert.equal(editRes.fact?.fact, "主用域名已切换为 `new-site.example.org`");
    assert.equal(editRes.fact?.category, "project");
    assert.ok(editRes.fact?.entities.includes("new-site.example.org"));
    assert.equal(editRes.fact?.entities.includes("old-domain.example.com"), false);

    // 3. Soft archive -> excluded from default listFacts, counted in archivedCount
    const archRes = await store.updateFact({
      id: domainFact.id,
      archived: true,
      nowIso: "2026-12-07T01:20:00.000Z",
    });
    assert.equal(archRes.ok, true);
    assert.equal(archRes.fact?.archivedAt, "2026-12-07T01:20:00.000Z");
    assert.equal(archRes.total, 1);
    assert.equal(archRes.archivedCount, 1);

    const activeOnly = await store.listFacts();
    assert.equal(activeOnly.facts.length, 1);
    assert.equal(activeOnly.facts[0].id, prefFact.id);
    assert.equal(activeOnly.archivedCount, 1);

    const withArchived = await store.listFacts({ includeArchived: true });
    assert.equal(withArchived.facts.length, 2);
    assert.equal(withArchived.archivedCount, 1);
    assert.equal(withArchived.facts[1].id, domainFact.id);
    assert.ok(withArchived.facts[1].archivedAt);

    // 4. Restore -> archivedAt cleared and returns to top (still pinned)
    const restoreRes = await store.updateFact({
      id: domainFact.id,
      archived: false,
      nowIso: "2026-12-07T01:25:00.000Z",
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.fact?.archivedAt, undefined);
    assert.equal(restoreRes.total, 2);
    assert.equal(restoreRes.archivedCount, 0);

    const restoredList = await store.listFacts();
    assert.equal(restoredList.facts.length, 2);
    assert.equal(restoredList.facts[0].id, domainFact.id);

    // 5. Invalid id & empty content fail cleanly
    const badId = await store.updateFact({ id: "fact_missing", pinned: true });
    assert.equal(badId.ok, false);
    assert.equal(badId.total, 2);
    const emptyContent = await store.updateFact({ id: domainFact.id, content: "   " });
    assert.equal(emptyContent.ok, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-085: searchMemoryGraph excludes archived facts, prioritizes active pinned facts within limit, and preserves anti-self-pollution", () => {
  const nowIso = "2026-12-07T02:00:00.000Z";
  const graph = {
    facts: [
      {
        id: "fact_pinned_rule",
        fact: "任何高危操作必须先经老板书面确认",
        category: "preference" as const,
        entities: ["高危操作"],
        confidence: 0.95,
        pinned: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: "fact_archived_exact",
        fact: "星云工坊仓库部署在东京节点",
        category: "project" as const,
        entities: ["星云工坊"],
        projectKey: "nebula-studio",
        confidence: 0.9,
        pinned: true,
        archivedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: "fact_active_match_1",
        fact: "星云工坊的前端构建命令是 npm run build",
        category: "project" as const,
        entities: ["星云工坊"],
        projectKey: "nebula-studio",
        confidence: 0.9,
        pinned: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: "fact_active_match_2",
        fact: "星云工坊使用 TypeScript 严格模式",
        category: "project" as const,
        entities: ["星云工坊"],
        projectKey: "nebula-studio",
        confidence: 0.85,
        pinned: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    edges: [],
  };

  // 1. Search with limit=2: pinned active fact is guaranteed first, archived fact is excluded, total <= limit
  const res = searchMemoryGraph(graph, "星云工坊构建命令", {
    limit: 2,
    nowMs: Date.parse(nowIso),
  });
  assert.equal(res.facts.length, 2);
  assert.equal(res.facts[0].id, "fact_pinned_rule");
  assert.equal(res.facts[1].id, "fact_active_match_1");
  assert.equal(
    res.facts.some((f) => f.id === "fact_archived_exact"),
    false,
    "Archived fact must NEVER enter regular recall",
  );

  // 2. Unrelated query: pinned fact is still recalled, but must NOT trigger false hasStrongDomainMatch
  const unrelated = searchMemoryGraph(
    {
      facts: [
        {
          id: "fact_pinned_proj",
          fact: "星云工坊部署规范",
          category: "project" as const,
          entities: ["星云工坊"],
          projectKey: "nebula-studio",
          confidence: 0.95,
          pinned: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      edges: [],
    },
    "今天下午天气怎么样",
    { limit: 3, nowMs: Date.parse(nowIso) },
  );
  assert.equal(unrelated.facts.length, 1);
  assert.equal(unrelated.facts[0].id, "fact_pinned_proj");
  assert.equal(unrelated.hasStrongDomainMatch, false);
  assert.deepEqual(unrelated.inferredProjectKeys, []);
});

test("T-085: ProactiveEngine exposes listMemoryFacts(includeArchived) and updateMemoryFact end-to-end", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t085-engine-"));
  const engine = new ProactiveEngine({
    store: new BotStateStore(tmpDir),
  });
  try {
    (engine as unknown as { settings: typeof DEFAULT_BOT_SETTINGS }).settings = {
      ...DEFAULT_BOT_SETTINGS,
      homeCwd: tmpDir,
      memoryFilePath: path.join(tmpDir, "MEMORY.md"),
    };

    await engine.memoryGraph.applyReconciliation([
      {
        op: "ADD",
        fact: "财务报表统一使用人民币计价",
        category: "preference",
        entities: ["财务报表", "人民币"],
      },
    ]);

    const list1 = await engine.listMemoryFacts({});
    assert.equal(list1.facts.length, 1);
    assert.equal(list1.archivedCount, 0);
    const id = list1.facts[0].id;

    const updated = await engine.updateMemoryFact({
      id,
      pinned: true,
      archived: true,
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.total, 0);
    assert.equal(updated.archivedCount, 1);

    const listActive = await engine.listMemoryFacts({ includeArchived: false });
    assert.equal(listActive.facts.length, 0);
    assert.equal(listActive.archivedCount, 1);

    const listAll = await engine.listMemoryFacts({ includeArchived: true });
    assert.equal(listAll.facts.length, 1);
    assert.equal(listAll.facts[0].pinned, true);
    assert.ok(listAll.facts[0].archivedAt);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
