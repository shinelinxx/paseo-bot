import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  DEFAULT_APPROVAL_LINK_TTL_MS,
  ApprovalLinkStore,
  extractApprovalTokenFromText,
  isApprovalLinkRenewRequest,
} from "../server/approval-links.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

function extractNonceFromHtml(html: string): string {
  const m = /var nonce = "([A-Za-z0-9_-]+)"/.exec(html);
  assert.ok(m, "Expected embedded nonce in pending approval HTML");
  return m[1];
}

test("T-046: GET /a/:token x10 is strictly read-only, POST enforces nonce CSRF & one-time burn, and callbacks targetAgentId", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t046-main-"));
  const testPort = 21000 + Math.floor(Math.random() * 8000);
  let nowMs = Date.parse("2026-11-30T08:00:00.000Z");
  const sentToAgents: Array<{ agentId: string; text: string }> = [];
  const outboundPayloads: any[] = [];

  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: (async (_u: any, init: any) => {
      outboundPayloads.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
    bridgeNowProvider: () => new Date(nowMs),
    approvalLinkNowProvider: () => nowMs,
    bridgeCoalesceWindowMs: 0,
  });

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
            webhookEnabled: true,
            webhookPort: testPort,
            desktopNotify: false,
            channelBridgeEnabled: true,
            channelBridgeOutboundUrl: "http://127.0.0.1:19991/hook",
            channelBridgeInboundToken: "tok_t046_test",
            approvalPublicBaseUrl: "https://approve.example.com",
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

    engine.attachPaseo({
      agents: {
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentToAgents.push({ agentId, text });
          },
        }),
      },
    } as unknown as PaseoApi);

    const baseUrl = engine.getWebhookBaseUrl();
    assert.ok(baseUrl);

    // Create a multi-option approval via createApproval
    const approval = await engine.createApproval({
      title: "仓位上限调整审批",
      actionSummary: [
        "实盘单票仓位参数待你拍板：",
        "- 方案 A（推荐）：单票上限提至 15% + 3% 移动止损",
        "- 方案 B（备选）：维持 10% 上限不变",
      ].join("\n"),
      payloadPreview: "详细回测参数与风控边界说明",
      riskLevel: "high",
      followUpPrompt: "[EXTERNAL_APPROVAL_CALLBACK]\n按老板选定方案执行",
      cwd: tmpDir,
      sourceAgentId: "target_lead_t046",
      bypassQuietHours: true,
    });
    await new Promise((r) => setTimeout(r, 30));

    // Verify WeChat outbound contains concise magic link URL
    assert.equal(outboundPayloads.length, 1);
    const pushText: string = outboundPayloads[0].plainText;
    const token = extractApprovalTokenFromText(pushText);
    assert.ok(token && token.length >= 40, `Expected 256-bit token in push text: ${pushText}`);
    assert.ok(pushText.includes(`https://approve.example.com/a/${token}`));
    assert.ok(pushText.includes("方案 A（推荐）"));
    assert.ok(pushText.includes("方案 B（备选）"));

    // 1. Red-Team Check 1: GET /a/:token x10 MUST NOT mutate state
    let latestNonce = "";
    for (let i = 0; i < 10; i += 1) {
      const getRes: Response = await fetch(`${baseUrl}/a/${token}`, { headers: { connection: "close" } });
      assert.equal(getRes.status, 200);
      const html = await getRes.text();
      assert.ok(html.includes("仓位上限调整审批"));
      assert.ok(html.includes("方案 A（推荐）"));
      assert.ok(html.includes("方案 B（备选）"));
      latestNonce = extractNonceFromHtml(html);
    }
    assert.equal(sentToAgents.length, 0, "GET requests must never trigger approval callbacks");
    assert.equal((await engine.approvalLinks.getByToken(token))?.status, "pending");

    // 2. Red-Team Check 2: Missing / invalid nonce -> 403; non-JSON Content-Type -> 415
    const badCtRes = await fetch(`${baseUrl}/a/${token}/decide`, {
      method: "POST",
      headers: { "content-type": "text/plain", connection: "close" },
      body: "approve",
    });
    assert.equal(badCtRes.status, 415);
    await badCtRes.text();

    const noNonceRes = await fetch(`${baseUrl}/a/${token}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ action: "choose", optionId: "A" }),
    });
    assert.equal(noNonceRes.status, 403);
    await noNonceRes.text();

    const wrongNonceRes = await fetch(`${baseUrl}/a/${token}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ nonce: "forged_nonce_123", action: "choose", optionId: "A" }),
    });
    assert.equal(wrongNonceRes.status, 403);
    await wrongNonceRes.text();

    // 3. Red-Team Check 3: Valid POST choose Option A + note -> 200, callbacks targetAgentId, burns token
    const decideRes = await fetch(`${baseUrl}/a/${token}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({
        nonce: latestNonce,
        action: "choose",
        optionId: "A",
        note: "先小仓位灰度观察 48 小时",
      }),
    });
    assert.equal(decideRes.status, 200);
    const decideJson = (await decideRes.json()) as { ok: boolean; status: string };
    assert.equal(decideJson.ok, true);
    assert.equal(sentToAgents.length, 1);
    assert.equal(sentToAgents[0].agentId, "target_lead_t046");
    assert.ok(sentToAgents[0].text.includes("先小仓位灰度观察 48 小时"));

    // Replay with same nonce -> 403 (nonce consumed); GET after decision -> shows already decided
    const replayRes = await fetch(`${baseUrl}/a/${token}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ nonce: latestNonce, action: "choose", optionId: "A" }),
    });
    assert.equal(replayRes.status, 403);
    await replayRes.text();

    const afterGetRes = await fetch(`${baseUrl}/a/${token}`, { headers: { connection: "close" } });
    assert.equal(afterGetRes.status, 200);
    const afterHtml = await afterGetRes.text();
    assert.ok(afterHtml.includes("无需重复操作"));
    assert.ok(afterHtml.includes("先小仓位灰度观察 48 小时"));

    // 4. Red-Team Check 6: Quoted renewal on ALREADY DECIDED approval MUST NOT resurrect it
    const renewClosed = await engine.handleInboundChannelMessage({
      channel: "wechat_private",
      externalMessageId: "ext_renew_closed",
      text: `[引用：https://approve.example.com/a/${token}]\n重新生成链接`,
    });
    assert.equal(renewClosed.ok, true);
    assert.equal(renewClosed.action, "approval");
    assert.equal((await engine.approvalLinks.getByToken(token))?.status, "decided");
    assert.ok(
      outboundPayloads.some((p) => String(p.plainText).includes("已完成处理") && String(p.plainText).includes("无需重新生成链接")),
    );

    // 5. Invalid token -> clean 404 without leaking internal approval IDs
    const notFoundRes = await fetch(`${baseUrl}/a/invalid_nonexistent_token_1234567890`, {
      headers: { connection: "close" },
    });
    assert.equal(notFoundRes.status, 404);
    const notFoundHtml = await notFoundRes.text();
    assert.ok(!notFoundHtml.includes(approval.id));
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-046: 24h expiry blocks POST, quoted renewal supersedes old token & issues new 24h token, and IP rate limit returns 429", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t046-expiry-"));
  const testPort = 21000 + Math.floor(Math.random() * 8000);
  let nowMs = Date.parse("2026-11-30T08:00:00.000Z");
  const outboundPayloads: any[] = [];
  const sentToAgents: Array<{ agentId: string; text: string }> = [];

  const store = new BotStateStore(tmpDir);
  const engine = new ProactiveEngine({
    store,
    bridgeFetchImpl: (async (_u: any, init: any) => {
      outboundPayloads.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
    bridgeNowProvider: () => new Date(nowMs),
    approvalLinkNowProvider: () => nowMs,
    approvalLinkRateLimitMax: 6,
    bridgeCoalesceWindowMs: 0,
  });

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
            webhookEnabled: true,
            webhookPort: testPort,
            desktopNotify: false,
            channelBridgeEnabled: true,
            channelBridgeOutboundUrl: "http://127.0.0.1:19990/hook",
            channelBridgeInboundToken: "tok_t046_exp",
            approvalPublicBaseUrl: "https://approve.example.com",
          },
        }),
        subscribe: () => () => undefined,
      } as any,
    );

    engine.attachPaseo({
      agents: {
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentToAgents.push({ agentId, text });
          },
        }),
      },
    } as unknown as PaseoApi);

    const baseUrl = engine.getWebhookBaseUrl();
    assert.ok(baseUrl);

    await engine.createApproval({
      title: "生产数据库迁移",
      actionSummary: "申请在低峰期执行生产库结构变更",
      riskLevel: "high",
      followUpPrompt: "[EXTERNAL_APPROVAL_CALLBACK]\n执行数据库迁移",
      cwd: tmpDir,
      sourceAgentId: "db_lead_01",
      bypassQuietHours: true,
    });
    await new Promise((r) => setTimeout(r, 30));

    const oldToken = extractApprovalTokenFromText(outboundPayloads[0]?.plainText);
    assert.ok(oldToken);

    // Get a valid nonce before expiry
    const preGet = await fetch(`${baseUrl}/a/${oldToken}`, {
      headers: { "x-forwarded-for": "203.0.113.10", connection: "close" },
    });
    assert.equal(preGet.status, 200);
    const preNonce = extractNonceFromHtml(await preGet.text());

    // Advance past 24h TTL -> GET returns 410 expired page, POST returns 410/403 and NEVER approves
    nowMs += DEFAULT_APPROVAL_LINK_TTL_MS + 60_000;
    const expGet = await fetch(`${baseUrl}/a/${oldToken}`, {
      headers: { "x-forwarded-for": "203.0.113.11", connection: "close" },
    });
    assert.equal(expGet.status, 410);
    const expHtml = await expGet.text();
    assert.ok(expHtml.includes("已过期"));
    assert.ok(expHtml.includes("重新生成链接"));

    const expPost = await fetch(`${baseUrl}/a/${oldToken}/decide`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.12",
        connection: "close",
      },
      body: JSON.stringify({ nonce: preNonce, action: "approve" }),
    });
    assert.ok(expPost.status === 403 || expPost.status === 410);
    await expPost.text();
    assert.equal(sentToAgents.length, 0);

    // Red-Team Check 5: Quoted renewal in WeChat supersedes old token and issues brand-new 24h token
    assert.equal(isApprovalLinkRenewRequest("[引用：https://approve.example.com/a/xxx]\n重新生成链接"), true);
    const renewRes = await engine.handleInboundChannelMessage({
      channel: "wechat_private",
      externalMessageId: "ext_renew_1",
      text: `[引用：详情与一键决策：https://approve.example.com/a/${oldToken}]\n重新生成链接`,
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(renewRes.ok, true);

    const latestOutbound = outboundPayloads[outboundPayloads.length - 1];
    const newToken = extractApprovalTokenFromText(latestOutbound?.plainText);
    assert.ok(newToken && newToken !== oldToken, "Renewal must issue a brand new token");
    assert.equal((await engine.approvalLinks.getByToken(oldToken))?.status, "superseded");

    // Persistence check: fresh ApprovalLinkStore instance loads newToken cleanly from disk
    const reloadedStore = new ApprovalLinkStore(path.join(tmpDir, "approval-links.json"), {
      nowProvider: () => nowMs,
    });
    assert.equal((await reloadedStore.getByToken(newToken))?.status, "pending");

    // New token works end-to-end for single-approval reject
    const newGet = await fetch(`${baseUrl}/a/${newToken}`, {
      headers: { "x-forwarded-for": "203.0.113.13", connection: "close" },
    });
    assert.equal(newGet.status, 200);
    const newNonce = extractNonceFromHtml(await newGet.text());

    const newPost = await fetch(`${baseUrl}/a/${newToken}/decide`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.14",
        connection: "close",
      },
      body: JSON.stringify({ nonce: newNonce, action: "reject", note: "推迟到周末维护窗口" }),
    });
    assert.equal(newPost.status, 200);
    await newPost.json();
    assert.equal(sentToAgents.length, 1);
    assert.ok(sentToAgents[0].text.includes("推迟到周末维护窗口"));

    // IP sliding window rate limit -> 7th request from same IP within window returns 429
    let got429 = false;
    for (let i = 0; i < 8; i += 1) {
      const r = await fetch(`${baseUrl}/a/${newToken}`, {
        headers: { "x-forwarded-for": "198.51.100.77", connection: "close" },
      });
      await r.text();
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, "Expected 429 rate-limit response on repeated requests from same IP");
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
