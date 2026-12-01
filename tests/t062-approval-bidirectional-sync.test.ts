import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  ChannelBridgeController,
  DEFAULT_BRIDGE_OUTBOUND_TIMEOUT_MS,
} from "../server/bridge.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

function attachFakePaseo(
  engine: ProactiveEngine,
  sentPrompts: Array<{ agentId: string; prompt: string }>,
): PluginServerContext {
  const fakePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          async send(prompt: string) {
            sentPrompts.push({ agentId, prompt });
            return { ok: true };
          },
        };
      },
      async list() {
        return [];
      },
    },
    workspaces: {
      async list() {
        return { entries: [] };
      },
    },
  } as unknown as PaseoApi;

  (engine as any).paseo = fakePaseo;

  return {
    addHook() {
      return () => undefined;
    },
    api: fakePaseo,
  } as unknown as PluginServerContext;
}

test("T-062: approval outbound timeout >= 15s and retries up to 3 times on transient 5xx/429/network errors", async () => {
  assert.ok(
    DEFAULT_BRIDGE_OUTBOUND_TIMEOUT_MS >= 15_000,
    `Expected DEFAULT_BRIDGE_OUTBOUND_TIMEOUT_MS >= 15000, got ${DEFAULT_BRIDGE_OUTBOUND_TIMEOUT_MS}`,
  );

  let attempts = 0;
  const controller = new ChannelBridgeController({
    getSettings: () => ({
      channelBridgeEnabled: true,
      channelBridgeOutboundUrl: "http://127.0.0.1:19999/outbound",
      channelBridgeOutboundToken: "test-token",
      channelBridgeInboundToken: "inbound-token",
      channelBridgeForwardEvents: ["proactive", "approval", "assistant_reply"],
      channelBridgeQuietHoursEnabled: false,
      channelBridgeQuietHoursStart: "23:30",
      channelBridgeQuietHoursEnd: "08:00",
    }),
    approvalRetryDelaysMs: [0, 0, 0],
    retryDelaysMs: [0, 0],
    fetchImpl: (async () => {
      attempts += 1;
      if (attempts === 1) return new Response("bad gateway", { status: 502 });
      if (attempts === 2) return new Response("rate limited", { status: 429 });
      if (attempts === 3) throw new Error("socket hang up");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const res = await controller.enqueueOutbound({
      event: "approval",
      messageId: "feed_retry_test",
      butlerName: "Paseo Bot",
      text: "DemoStudio 有一项审批待你确认：切模放行",
      approvalId: "apr_retry_test",
      bypassQuietHours: true,
    });
    assert.equal(res.dispatched, true);
    assert.equal(attempts, 4);
    assert.ok(warnings.some((w) => w.includes("apr_retry_test")));
  } finally {
    console.warn = origWarn;
    controller.stop();
  }
});

test("T-062: external channel short-code approval syncs Paseo Bot messages, unread, worker, beacon, and Magic Link", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t062-ext-"));
  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store });
  const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
  const agentId = crypto.randomUUID();

  try {
    await engine.start(attachFakePaseo(engine, sentPrompts), {
      read: async () => ({
        status: "ready" as const,
        values: {
          ...DEFAULT_BOT_SETTINGS,
          homeCwd: tmpDir,
          memoryFilePath: path.join(tmpDir, "MEMORY.md"),
          webhookEnabled: false,
          desktopNotify: false,
          channelBridgeEnabled: false,
          approvalPublicBaseUrl: "https://approve.example.com",
        },
      }),
      subscribe: () => () => undefined,
    } as any);

    await store.mutate((draft) => {
      draft.workers.push({
        id: "wrk_perm_01",
        agentId,
        title: "Frontend Team",
        cwd: tmpDir,
        provider: "antigravity/gemini-4-neon",
        isolation: "local",
        status: "permission",
        goal: "Handle model failover",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        notifyChiefOnFinish: true,
      });
    });

    const created = await engine.createExternalApproval({
      title: "Model Failover Guard",
      summary: "Upstream quota exhausted after 55 tool calls. Confirm failover.",
      riskLevel: "high",
      targetAgentId: agentId,
      cwd: tmpDir,
      suggestedAction: "Switch frontend worker model and resume.",
    });

    const beforeState = await store.load();
    const beforeBeacon = engine.computeBeaconState(beforeState);
    assert.equal(beforeBeacon.status, "needs_approval");
    assert.equal(beforeBeacon.pendingApprovalCount, 1);
    assert.ok(beforeBeacon.unreadCount >= 1);

    const inboundRes = await engine.handleInboundChannelMessage({
      text: `确认 ${created.shortCode}`,
      channel: "external_chat",
      externalMessageId: "ext_msg_001",
      senderName: "Owner",
    });
    assert.equal(inboundRes.ok, true);
    assert.equal(inboundRes.action, "approval");

    const afterState = await store.load();
    const apr = afterState.approvals.find((a) => a.id === created.approvalId);
    assert.equal(apr?.status, "approved");

    const worker = afterState.workers.find((w) => w.agentId === agentId);
    assert.equal(worker?.status, "running");

    const origMsg = afterState.messages.find((m) => m.approvalId === created.approvalId && m.kind === "approval");
    assert.equal(origMsg?.unread, false);

    const origFeed = afterState.feed.find((f) => f.approvalId === created.approvalId);
    assert.equal(origFeed?.unread, false);

    const ackMsg = afterState.messages.find(
      (m) => m.kind === "chat" && m.approvalId === created.approvalId && m.originChannel === "external:external_chat",
    );
    assert.ok(ackMsg, "Confirmation ack bubble must be persisted to Paseo Bot chat stream");
    assert.equal(ackMsg.unread, false);

    const afterBeacon = engine.computeBeaconState(afterState);
    assert.equal(afterBeacon.pendingApprovalCount, 0);
    assert.equal(afterBeacon.unreadCount, 0);
    assert.equal(afterBeacon.status, "running");

    // Downstream agent received approval callback
    assert.ok(sentPrompts.some((p) => p.agentId === agentId && p.prompt.includes(created.approvalId)));
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-062: Magic Link POST /a/:token/decide for decision & permission syncs unread, worker, stream ack, and beacon", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t062-magic-"));
  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store });
  const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
  const agentId = crypto.randomUUID();
  const port = 17900 + crypto.randomInt(0, 900);

  try {
    await engine.start(attachFakePaseo(engine, sentPrompts), {
      read: async () => ({
        status: "ready" as const,
        values: {
          ...DEFAULT_BOT_SETTINGS,
          homeCwd: tmpDir,
          memoryFilePath: path.join(tmpDir, "MEMORY.md"),
          webhookEnabled: true,
          webhookPort: port,
          desktopNotify: false,
          channelBridgeEnabled: false,
          approvalPublicBaseUrl: `http://127.0.0.1:${port}`,
        },
      }),
      subscribe: () => () => undefined,
    } as any);

    const itemId = `dec_${crypto.randomUUID().slice(0, 8)}`;
    await store.mutate((draft) => {
      draft.workers.push({
        id: "wrk_dec_01",
        agentId,
        title: "Demo Project Lead",
        cwd: tmpDir,
        provider: "antigravity/gemini-4-neon",
        isolation: "local",
        status: "permission",
        goal: "Choose rollout plan",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        notifyChiefOnFinish: true,
      });
      draft.messages.push({
        id: "msg_dec_unread",
        createdAt: new Date().toISOString(),
        role: "assistant",
        kind: "proactive",
        text: "Demo Project Lead has 2 plans awaiting your decision.",
        images: [],
        links: [],
        quickActions: [],
        status: "done",
        agentId,
        unread: true,
      });
      draft.feed.unshift({
        id: "feed_dec_unread",
        createdAt: new Date().toISOString(),
        level: "notify",
        title: "Demo Project Lead",
        summary: "2 plans awaiting your decision.",
        actions: [],
        inProgress: false,
        agentId,
        unread: true,
      });
    });

    const linkRec = await (engine as any).approvalLinks.createLink({
      itemId,
      kind: "decision",
      shortCode: "4321",
      title: "Rollout Strategy",
      sourceGroup: "Demo Project",
      riskLevel: "medium",
      summary: "Choose Plan A or Plan B",
      options: [
        { id: "A", label: "方案 A（推荐）", description: "Gradual rollout", recommended: true },
        { id: "B", label: "方案 B", description: "Immediate rollout", recommended: false },
      ],
      agentId,
      originChannel: "external_chat",
    });

    // 1. GET /a/:token to obtain CSRF nonce
    const getRes = await fetch(`http://127.0.0.1:${port}/a/${linkRec.token}`);
    assert.equal(getRes.status, 200);
    const html = await getRes.text();
    const nonceMatch = html.match(/name="nonce"\s+value="([^"]+)"/i) || html.match(/nonce['"]?\s*[:=]\s*['"]([^'"]+)['"]/i);
    assert.ok(nonceMatch?.[1], "Expected CSRF nonce in Magic Link HTML");

    // 2. POST /a/:token/decide
    const postRes = await fetch(`http://127.0.0.1:${port}/a/${linkRec.token}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nonce: nonceMatch[1],
        action: "choose",
        optionId: "A",
        note: "Proceed carefully",
      }),
    });
    assert.equal(postRes.status, 200);
    const postJson = (await postRes.json()) as { ok: boolean; status: string };
    assert.equal(postJson.ok, true);

    const afterState = await store.load();
    const origMsg = afterState.messages.find((m) => m.id === "msg_dec_unread");
    assert.equal(origMsg?.unread, false, "Original unread proactive message must be cleared");

    const origFeed = afterState.feed.find((f) => f.id === "feed_dec_unread");
    assert.equal(origFeed?.unread, false, "Original unread feed item must be cleared");

    const worker = afterState.workers.find((w) => w.agentId === agentId);
    assert.equal(worker?.status, "running", "Permission worker must resume to running");

    const ackMsg = afterState.messages.find(
      (m) => m.kind === "chat" && m.agentId === agentId && m.originChannel === "magic_link",
    );
    assert.ok(ackMsg, "Magic Link confirmation ack bubble must be visible in Paseo Bot stream");
    assert.equal(ackMsg.unread, false);

    const beacon = engine.computeBeaconState(afterState);
    assert.equal(beacon.pendingApprovalCount, 0);
    assert.equal(beacon.unreadCount, 0);
    assert.equal(beacon.status, "running");

    assert.ok(sentPrompts.some((p) => p.agentId === agentId && p.prompt.includes("方案 A")));
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-062: reverse symmetry — Paseo Bot panel resolveApproval invalidates short code, callback, Magic Link, and permission worker", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t062-panel-"));
  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({ store });
  const sentPrompts: Array<{ agentId: string; prompt: string }> = [];
  const agentId = crypto.randomUUID();

  try {
    await engine.start(attachFakePaseo(engine, sentPrompts), {
      read: async () => ({
        status: "ready" as const,
        values: {
          ...DEFAULT_BOT_SETTINGS,
          homeCwd: tmpDir,
          memoryFilePath: path.join(tmpDir, "MEMORY.md"),
          webhookEnabled: false,
          desktopNotify: false,
          channelBridgeEnabled: false,
          approvalPublicBaseUrl: "https://approve.example.com",
        },
      }),
      subscribe: () => () => undefined,
    } as any);

    await store.mutate((draft) => {
      draft.workers.push({
        id: "wrk_panel_01",
        agentId,
        title: "Panel Worker",
        cwd: tmpDir,
        provider: "antigravity/gemini-4-neon",
        isolation: "local",
        status: "permission",
        goal: "Await panel approval",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        notifyChiefOnFinish: true,
      });
    });

    const created = await engine.createExternalApproval({
      title: "Panel Approval Sync Test",
      summary: "Verify panel confirmation consumes short code and Magic Link.",
      riskLevel: "high",
      targetAgentId: agentId,
      cwd: tmpDir,
    });

    assert.equal(
      (engine as any).bridge.resolveApprovalIdByShortCode(created.shortCode),
      created.approvalId,
    );

    const resolveRes = await engine.resolveApproval({
      id: created.approvalId,
      decision: "approved",
      note: "Approved in Paseo panel",
    });
    assert.equal(resolveRes.ok, true);

    // Short code and decision callback must be invalidated
    assert.equal((engine as any).bridge.resolveApprovalIdByShortCode(created.shortCode), null);
    assert.equal((engine as any).bridge.findDecisionCallback({ code: created.shortCode }), null);

    // Magic Link must be marked approved (no longer pending)
    const links = await (engine as any).approvalLinks.listRecords?.();
    if (Array.isArray(links)) {
      const matched = links.find((l: { itemId: string }) => l.itemId === created.approvalId);
      assert.equal(matched?.status, "approved");
    }

    // Worker and beacon must be synced cleanly
    const state = await store.load();
    const worker = state.workers.find((w) => w.agentId === agentId);
    assert.equal(worker?.status, "running");

    const beacon = engine.computeBeaconState(state);
    assert.equal(beacon.pendingApprovalCount, 0);
    assert.equal(beacon.unreadCount, 0);
    assert.equal(beacon.status, "running");
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
