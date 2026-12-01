import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { analyzeSessionsForTidy, isProtectedCompanyAgent } from "../server/tidy.ts";

test("isProtectedCompanyAgent detects company, dept, lifecycle, and agent-company labels accurately", () => {
  assert.equal(isProtectedCompanyAgent({ labels: { company: "paseo-bot-studio" } }), true);
  assert.equal(isProtectedCompanyAgent({ labels: { dept: "routing-engine" } }), true);
  assert.equal(isProtectedCompanyAgent({ labels: { lifecycle: "resident" } }), true);
  assert.equal(isProtectedCompanyAgent({ labels: { "agent-company": "true" } }), true);
  assert.equal(isProtectedCompanyAgent({ labels: { "agent-company/role": "lead" } }), true);
  assert.equal(isProtectedCompanyAgent({ labels: { "paseo-company/dept": "qa" } }), true);

  // Empty / whitespace / unrelated labels are NOT protected
  assert.equal(isProtectedCompanyAgent({ labels: { company: "   ", dept: "" } }), false);
  assert.equal(isProtectedCompanyAgent({ labels: { "tidy.category": "插件" } }), false);
  assert.equal(isProtectedCompanyAgent({ labels: {} }), false);
  assert.equal(isProtectedCompanyAgent(null), false);
  assert.equal(isProtectedCompanyAgent(undefined), false);
});

test("analyzeSessionsForTidy skips protected AI company agents and preserves their workspaces", async () => {
  const staleIso = new Date(Date.now() - 48 * 3_600_000).toISOString();
  const recentIso = new Date(Date.now() - 10 * 60_000).toISOString();

  const fakePaseo = {
    workspaces: {
      async list() {
        return {
          entries: [
            {
              id: "ws_company",
              title: "PaseoBot Studio",
              projectRootPath: "/home/demo/Documents/paseo/paseo-bot",
              workspaceDirectory: "/home/demo/Documents/paseo/paseo-bot",
              workspaceKind: "local",
              createdAt: staleIso,
            },
            {
              id: "ws_normal",
              title: "帮我改一下这个文件",
              projectRootPath: "/home/demo/Documents/demo",
              workspaceDirectory: "/home/demo/Documents/demo",
              workspaceKind: "local",
              createdAt: staleIso,
            },
          ],
        };
      },
    },
    agents: {
      async list() {
        return {
          entries: [
            {
              agent: {
                id: "agt_lead_company",
                workspaceId: "ws_company",
                cwd: "/home/demo/Documents/paseo/paseo-bot",
                title: "改动文件",
                status: "idle",
                updatedAt: staleIso,
                createdAt: staleIso,
                labels: { company: "paseo-bot-studio", dept: "butler-lead" },
              },
            },
            {
              agent: {
                id: "agt_qa_company",
                workspaceId: "ws_company",
                cwd: "/home/demo/Documents/paseo/paseo-bot",
                title: "49/49 passed",
                status: "closed",
                updatedAt: staleIso,
                createdAt: staleIso,
                labels: { lifecycle: "resident" },
              },
            },
            {
              agent: {
                id: "agt_normal_idle",
                workspaceId: "ws_normal",
                cwd: "/home/demo/Documents/demo",
                title: "帮我改一下这个文件",
                status: "idle",
                updatedAt: recentIso,
                createdAt: recentIso,
                labels: {},
              },
            },
          ],
        };
      },
      ref() {
        return {
          timeline: {
            async refetch() {
              return { entries: [] };
            },
          },
        };
      },
    },
    terminals: {
      async list() {
        return { entries: [] };
      },
    },
  } as unknown as PaseoApi;

  const plan = await analyzeSessionsForTidy({
    paseo: fakePaseo,
    idleArchiveHours: 24,
    closedArchiveHours: 8,
    ensurePinnedHubs: false,
    writeObsidianDigest: false,
    homeCwd: os.tmpdir(),
  });

  // Protected AI company agents must NOT appear in renames, merges, or archives
  assert.equal(plan.scannedAgents, 1);
  assert.equal(
    plan.renames.some(
      (r) => r.agentId === "agt_lead_company" || r.agentId === "agt_qa_company" || r.workspaceId === "ws_company",
    ),
    false,
  );
  assert.equal(
    plan.archives.some(
      (a) => a.agentId === "agt_lead_company" || a.agentId === "agt_qa_company" || a.workspaceId === "ws_company",
    ),
    false,
  );
  assert.equal(
    plan.merges.some(
      (m) =>
        m.keeperAgentId === "agt_lead_company" ||
        m.keeperAgentId === "agt_qa_company" ||
        m.secondaries.some((s) => s.agentId === "agt_lead_company" || s.agentId === "agt_qa_company"),
    ),
    false,
  );

  // Normal non-company session is still eligible for tidy rename
  assert.equal(
    plan.renames.some((r) => r.agentId === "agt_normal_idle"),
    true,
  );
});

test("maybeAutoRenameSessionAfterTurn and maybeHintDuplicateSessionOnStart skip protected company agents", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-tidy-protect-"));
  const engine = new ProactiveEngine({ store: new BotStateStore(dir) });

  let timelineRefetched = false;
  let timelineAppended = false;
  let workspaceTitleSet = false;

  const fakePaseo = {
    agents: {
      ref(id: string) {
        return {
          id,
          async refresh() {
            return {
              agent: {
                id,
                cwd: "/home/demo/Documents/paseo/paseo-bot",
                title: "大老板",
                workspaceId: "ws_company",
                archivedAt: null,
                labels: { company: "paseo-bot-studio", dept: "butler-lead" },
              },
            };
          },
          timeline: {
            async refetch() {
              timelineRefetched = true;
              return {
                entries: [
                  {
                    turnId: "turn_1",
                    item: { type: "user_message", text: "帮我检查一下今天的新改动" },
                  },
                ],
              };
            },
            async append() {
              timelineAppended = true;
            },
          },
        };
      },
    },
    workspaces: {
      ref() {
        return {
          async refresh() {
            return { id: "ws_company", title: "大老板", workspaceKind: "local", pinnedAt: null };
          },
          async setTitle() {
            workspaceTitleSet = true;
          },
        };
      },
    },
  } as unknown as PaseoApi;

  const targetAgent = {
    id: "agt_company_lead",
    cwd: "/home/demo/Documents/paseo/paseo-bot",
    title: "大老板",
    background: false,
  };

  // Invoke both private hooks directly via type-safe bridge
  const internals = engine as unknown as {
    maybeAutoRenameSessionAfterTurn: (
      agent: typeof targetAgent,
      turnId: string | null,
      paseo: PaseoApi,
    ) => Promise<void>;
    maybeHintDuplicateSessionOnStart: (
      agent: typeof targetAgent,
      turnId: string | null,
      paseo: PaseoApi,
    ) => Promise<void>;
  };

  await internals.maybeAutoRenameSessionAfterTurn(targetAgent, "turn_1", fakePaseo);
  await internals.maybeHintDuplicateSessionOnStart(targetAgent, "turn_1", fakePaseo);

  // Must exit early before touching timeline or workspace title
  assert.equal(timelineRefetched, false);
  assert.equal(timelineAppended, false);
  assert.equal(workspaceTitleSet, false);
});
