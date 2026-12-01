import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  renderApprovalExpiredHtml,
  renderApprovalNotFoundHtml,
} from "../server/approval-links.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

function makeMinimalDesktopServer(): PluginServerContext {
  const fakePaseo = {
    agents: {
      async list() {
        return [];
      },
      ref() {
        return {
          async send() {
            return { ok: true };
          },
        };
      },
    },
    workspaces: {
      async list() {
        return { entries: [] };
      },
    },
  } as unknown as PaseoApi;

  return {
    addHook() {
      return () => undefined;
    },
    api: fakePaseo,
  } as unknown as PluginServerContext;
}

test("T-061: legacy v0.3/v0.4 state.json upgrades cleanly without errors or data loss", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t061-legacy-"));
  const legacyStatePath = path.join(tmpDir, "state.json");

  // Simulate an older v0.3 state.json missing sensors, generalAgentId, l1AgentId, messages, routingTelemetry
  const legacyState = {
    chiefAgentId: "agt_legacy_chief",
    chiefWorkspaceId: "wks_legacy_chief",
    butlerNameOverride: null,
    userNameOverride: null,
    runtimePaused: null,
    wakeTimestamps: [],
    dismissedSuggestionIds: [],
    triggers: [
      {
        id: "trg_legacy_01",
        name: "Daily Digest",
        kind: "schedule",
        enabled: true,
        cron: "0 9 * * *",
        instruction: "Summarize pending tasks",
        cwd: tmpDir,
        governance: "notify",
        noiseRules: [],
        approvedCount: 1,
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
    ],
    feed: [
      {
        id: "feed_legacy_01",
        createdAt: "2026-10-01T09:00:00.000Z",
        level: "notify",
        title: "Daily Digest",
        summary: "Everything is on track today.",
        actions: [],
        inProgress: false,
        unread: false,
      },
    ],
    approvals: [],
    workers: [],
  };
  await fs.writeFile(legacyStatePath, JSON.stringify(legacyState, null, 2), "utf8");

  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store });
  try {
    await engine.start(makeMinimalDesktopServer(), {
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
    } as any);

    const loaded = await store.load();
    assert.equal(loaded.chiefAgentId, "agt_legacy_chief");
    assert.equal(loaded.generalAgentId, null);
    assert.equal(loaded.l1AgentId, null);
    assert.equal(loaded.triggers.length, 1);
    assert.ok(Array.isArray(loaded.sensors) && loaded.sensors.length >= 2);
    assert.ok(loaded.sensors.every((s) => s.enabled === false), "Default sensors must start disabled");
    assert.ok(loaded.messages.length >= 1, "Legacy feed items should project into single-stream messages");

    const snapshot = await engine.getSnapshot();
    assert.equal(snapshot.pendingApprovalCount, 0);
    assert.ok(snapshot.beacon);
    assert.equal(snapshot.beacon.status, "idle");
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-061: default desktop-only user (no external bridge, no public approval URL, no sensors, no AI company) works cleanly", async () => {
  // Verify safe open-source defaults
  assert.equal(DEFAULT_BOT_SETTINGS.channelBridgeEnabled, false);
  assert.equal(DEFAULT_BOT_SETTINGS.channelBridgeOutboundUrl, "");
  assert.equal(DEFAULT_BOT_SETTINGS.channelBridgeInboundToken, "");
  assert.equal(DEFAULT_BOT_SETTINGS.approvalPublicBaseUrl, "");

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t061-desktop-"));
  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store });
  try {
    await engine.start(makeMinimalDesktopServer(), {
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
    } as any);

    const apr = await engine.createApproval({
      title: "Delete Temporary Build Cache",
      actionSummary: "Clear stale build artifacts before release.",
      riskLevel: "medium",
      followUpPrompt: "echo done",
      cwd: tmpDir,
      sourceAgentId: crypto.randomUUID(),
    });
    assert.equal(apr.status, "pending");

    const beforeSummary = await engine.getSummary();
    assert.equal(beforeSummary.pendingApprovalCount, 1);
    assert.equal(beforeSummary.beacon?.status, "needs_approval");

    const res = await engine.resolveApproval({
      id: apr.id,
      decision: "rejected",
      note: "Skip for now",
    });
    assert.equal(res.ok, true);

    const afterSummary = await engine.getSummary();
    assert.equal(afterSummary.pendingApprovalCount, 0);
    assert.equal(afterSummary.unreadCount, 0);
    assert.equal(afterSummary.beacon?.status, "idle");

    // Channel-neutral approval HTML pages must not assume a specific external chat app
    const notFoundHtml = renderApprovalNotFoundHtml();
    const expiredHtml = renderApprovalExpiredHtml({
      token: "tok_demo",
      itemId: apr.id,
      kind: "approval",
      shortCode: "1234",
      title: apr.title,
      sourceGroup: "Demo Workspace",
      riskLevel: "medium",
      summary: apr.actionSummary,
      options: [],
      originChannel: "paseo",
      status: "pending",
      createdAt: new Date(Date.now() - 48 * 3_600_000).toISOString(),
      expiresAt: new Date(Date.now() - 24 * 3_600_000).toISOString(),
    });
    assert.doesNotMatch(notFoundHtml, /在微信中/u);
    assert.doesNotMatch(expiredHtml, /在微信中/u);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-061: static privacy hygiene check across open-source source directories", async () => {
  const repoRoot = process.cwd();
  const targetDirs = ["server", "client", "shared", "prompts"];
  const rootFiles = ["index.server.ts", "index.client.tsx"];

  // Build patterns dynamically so the test file itself never embeds sensitive literals
  const forbiddenPatterns: Array<{ label: string; re: RegExp }> = [
    { label: "personal_domain", re: new RegExp(`shine` + `lin\\.net`, "i") },
    { label: "local_mac_home", re: new RegExp(`/Users/` + `shine` + `lin`, "i") },
    { label: "private_project_1", re: new RegExp(`Money` + `Printer`, "i") },
    { label: "private_project_2", re: new RegExp(`Phi` + `Pal`, "i") },
    { label: "private_project_3", re: new RegExp(`Card` + `Concierge`, "i") },
    { label: "private_project_4", re: new RegExp(`qqq-bro` + `-bot`, "i") },
    { label: "private_id", re: new RegExp(`wx` + `id_`, "i") },
    { label: "hardcoded_channel_prompt", re: new RegExp(`在微` + `信中`, "u") },
  ];

  async function collectFiles(dir: string): Promise<string[]> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await collectFiles(full)));
      } else if (/\.(ts|tsx|md|json)$/i.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  }

  const files: string[] = [];
  for (const d of targetDirs) {
    files.push(...(await collectFiles(path.join(repoRoot, d))));
  }
  for (const f of rootFiles) {
    files.push(path.join(repoRoot, f));
  }

  const violations: string[] = [];
  for (const file of files) {
    const content = await fs.readFile(file, "utf8");
    const rel = path.relative(repoRoot, file);
    for (const { label, re } of forbiddenPatterns) {
      if (re.test(content)) {
        violations.push(`${rel} matched ${label}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Privacy violations found: ${violations.join(", ")}`);
});
