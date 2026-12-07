import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";
import { registerBotAgentTools } from "../server/tools.ts";
import {
  MAX_VOICE_ALERT_TTS_CHARS,
  VoiceAlertClient,
  normalizeVoiceAlertBaseUrl,
  redactVoiceAlertSecrets,
  sanitizeVoiceAlertText,
} from "../server/voice-alert.ts";
import { BotSettingsSchema, DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown> | null;
}

async function withMockVoiceAlertServer(
  handler: (
    req: CapturedRequest,
    res: http.ServerResponse,
  ) => void,
  run: (baseUrl: string, captured: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const captured: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> | null = null;
      if (raw.trim()) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      const entry: CapturedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      };
      captured.push(entry);
      handler(entry, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl, captured);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("T-082: BotSettingsSchema keeps 100% backward compatibility with voice alert disabled by default", () => {
  const legacyParsed = BotSettingsSchema.parse({
    butlerName: "Legacy Bot",
    webhookPort: 16789,
  });
  assert.equal(legacyParsed.voiceAlertEnabled, false);
  assert.equal(legacyParsed.voiceAlertBaseUrl, "");
  assert.equal(legacyParsed.voiceAlertToken, "");
  assert.equal(legacyParsed.voiceAlertApprovalEscalateMin, 5);
  assert.equal(legacyParsed.voiceAlertAutoOnCriticalError, false);
});

test("T-082: sanitizeVoiceAlertText strips URLs/Markdown/newlines and enforces <=120 chars; URL validation is strict", () => {
  const dirty =
    "### **生产告警**\n请查看 [详情页](https://example.com/a/b?k=1) 与 `https://internal.example.org/log`。\n" +
    "这是一段非常长的说明文本，用于验证语音播报稿在清洗掉链接和标记符号之后会被安全截断在 120 个字符以内，避免播报超时或者出现乱码截断现象，确保电话语音清晰可读。";
  const cleaned = sanitizeVoiceAlertText("**高危审批**", dirty);
  assert.ok(Array.from(cleaned).length <= MAX_VOICE_ALERT_TTS_CHARS);
  assert.ok(!cleaned.includes("https://"));
  assert.ok(!cleaned.includes("**"));
  assert.ok(!cleaned.includes("###"));
  assert.ok(!cleaned.includes("\n"));
  assert.ok(cleaned.startsWith("高危审批，"));

  assert.deepEqual(normalizeVoiceAlertBaseUrl("http://127.0.0.1:18000///"), {
    ok: true,
    url: "http://127.0.0.1:18000",
  });
  assert.equal(normalizeVoiceAlertBaseUrl("ftp://127.0.0.1:18000").ok, false);
  assert.equal(normalizeVoiceAlertBaseUrl("").ok, false);
  assert.equal(
    redactVoiceAlertSecrets("failed with tok_secret_xyz123", "tok_secret_xyz123"),
    "failed with [REDACTED]",
  );
});

test("T-082: VoiceAlertClient fails closed when disabled or unconfigured without making HTTP requests", async () => {
  const disabledClient = new VoiceAlertClient(() => ({
    enabled: false,
    baseUrl: "http://127.0.0.1:19999",
    token: "tok_test",
  }));
  const r1 = await disabledClient.callAlert({ message: "test" });
  assert.equal(r1.ok, false);
  assert.equal(r1.status, "unconfigured");

  const missingTokenClient = new VoiceAlertClient(() => ({
    enabled: true,
    baseUrl: "http://127.0.0.1:19999",
    token: "",
  }));
  const r2 = await missingTokenClient.callAlert({ message: "test" });
  assert.equal(r2.ok, false);
  assert.equal(r2.status, "unconfigured");
});

test("T-082: VoiceAlertClient Mock HTTP covers auth header, no slot, sent/dry_run/suppressed, 401/403/429/502/503, status, and zero token leak", async () => {
  const secretToken = "alert_secret_tok_do_not_leak_9988";
  let mode: "sent" | "dry_run" | "suppressed" | "401" | "403" | "429" | "502" | "503" = "sent";

  await withMockVoiceAlertServer(
    (req, res) => {
      if (req.url === "/api/alerts/status" && req.method === "GET") {
        if (req.headers["x-alert-token"] !== secretToken) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "unauthorized" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            configured: true,
            muted: false,
            daily_used: 2,
            daily_max: 10,
            dedup_sec: 600,
            min_interval_sec: 60,
            allowed_phones_masked: ["138****0000"],
            recent_logs: [
              {
                id: 7,
                created_at: 1765000000,
                source: "paseo-bot",
                severity: "critical",
                dedup_key: "sentinel:apr_1",
                phone_masked: "138****0000",
                tts_summary: "高危审批超时",
                status: "sent",
                reason: "",
              },
            ],
          }),
        );
        return;
      }

      if (req.url === "/api/alerts/call" && req.method === "POST") {
        if (mode === "401") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: `bad token ${secretToken}` }));
          return;
        }
        if (mode === "403") {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "phone not in whitelist" }));
          return;
        }
        if (mode === "429") {
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "已达今日电话告警上限" }));
          return;
        }
        if (mode === "502") {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, status: "failed", error: "device offline", log_id: 15 }));
          return;
        }
        if (mode === "503") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "BMALERTTOKEN not configured" }));
          return;
        }
        if (mode === "suppressed") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              status: "suppressed",
              suppressed: true,
              reason: "dedup_cooldown",
              log_id: 14,
            }),
          );
          return;
        }
        if (mode === "dry_run") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              status: "dry_run",
              suppressed: false,
              device_id: 1,
              slot: 1,
              phone_masked: "138****0000",
              tts_text: "演练自检，通道正常",
              log_id: 13,
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            status: "sent",
            suppressed: false,
            device_id: 1,
            slot: 1,
            phone_masked: "138****0000",
            tts_text: "高危审批超时，请立即处理",
            log_id: 12,
          }),
        );
      }
    },
    async (baseUrl, captured) => {
      const client = new VoiceAlertClient(() => ({
        enabled: true,
        baseUrl,
        token: secretToken,
      }));

      // 1. sent
      mode = "sent";
      const sentRes = await client.callAlert({
        severity: "critical",
        title: "高危审批超时",
        message: "请立即确认 https://example.com/secret",
        dedupKey: "sentinel:apr_1",
      });
      assert.equal(sentRes.ok, true);
      assert.equal(sentRes.status, "sent");
      assert.equal(sentRes.phoneMasked, "138****0000");
      assert.equal(sentRes.logId, 12);
      assert.equal(captured[0].headers["x-alert-token"], secretToken);
      assert.equal(captured[0].body?.source, "paseo-bot");
      assert.equal(captured[0].body?.phone, "");
      assert.equal("slot" in (captured[0].body ?? {}), false, "Client MUST NEVER send slot");
      assert.equal(String(captured[0].body?.message ?? "").includes("https://"), false);

      // 2. dry_run
      mode = "dry_run";
      const dryRes = await client.callAlert({
        severity: "normal",
        title: "演练自检",
        message: "通道正常",
        dryRun: true,
      });
      assert.equal(dryRes.ok, true);
      assert.equal(dryRes.status, "dry_run");
      assert.equal(captured[1].body?.dry_run, true);

      // 3. suppressed
      mode = "suppressed";
      const supRes = await client.callAlert({ message: "重复测试", dedupKey: "k1" });
      assert.equal(supRes.ok, true);
      assert.equal(supRes.status, "suppressed");
      assert.equal(supRes.suppressed, true);
      assert.equal(supRes.reason, "dedup_cooldown");

      // 4. Error codes 401 / 403 / 429 / 502 / 503 with zero token leak
      for (const errMode of ["401", "403", "429", "502", "503"] as const) {
        mode = errMode;
        const errRes = await client.callAlert({ message: `err_${errMode}` });
        assert.equal(errRes.ok, false);
        assert.equal(errRes.status, "failed");
        assert.equal(errRes.statusCode, Number(errMode));
        assert.ok(errRes.error && !errRes.error.includes(secretToken), "Token must NEVER leak");
      }

      // 5. GET /api/alerts/status
      const statusRes = await client.getStatus();
      assert.equal(statusRes.ok, true);
      assert.equal(statusRes.configured, true);
      assert.equal(statusRes.muted, false);
      assert.equal(statusRes.dailyUsed, 2);
      assert.equal(statusRes.dailyMax, 10);
      assert.deepEqual(statusRes.allowedPhonesMasked, ["138****0000"]);
      assert.equal(statusRes.recentLogs?.length, 1);
    },
  );
});

test("T-082: ProactiveEngine escalates high-risk pending Sentinel approvals ONCE after timeout and respects P0 critical flag", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t082-engine-"));
  const engine = new ProactiveEngine();
  try {
    await withMockVoiceAlertServer(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            status: "sent",
            suppressed: false,
            phone_masked: "138****0000",
            log_id: 99,
          }),
        );
      },
      async (baseUrl, captured) => {
        const store = new BotStateStore(tmpDir);
        const now = Date.parse("2026-12-06T09:00:00.000Z");
        await store.mutate((draft) => {
          draft.approvals.push(
            {
              id: "apr_high_old",
              title: "生产数据库迁移",
              actionSummary: "执行高危变更",
              riskLevel: "high",
              status: "pending",
              followUpPrompt: "proceed",
              cwd: tmpDir,
              createdAt: new Date(now - 6 * 60_000).toISOString(),
            },
            {
              id: "apr_high_fresh",
              title: "刚提交的高危变更",
              actionSummary: "等待中",
              riskLevel: "high",
              status: "pending",
              followUpPrompt: "proceed",
              cwd: tmpDir,
              createdAt: new Date(now - 2 * 60_000).toISOString(),
            },
            {
              id: "apr_med_old",
              title: "普通配置更新",
              actionSummary: "中风险",
              riskLevel: "medium",
              status: "pending",
              followUpPrompt: "proceed",
              cwd: tmpDir,
              createdAt: new Date(now - 10 * 60_000).toISOString(),
            },
            {
              id: "apr_high_resolved",
              title: "已批准高危变更",
              actionSummary: "已处理",
              riskLevel: "high",
              status: "approved",
              followUpPrompt: "proceed",
              cwd: tmpDir,
              createdAt: new Date(now - 10 * 60_000).toISOString(),
            },
          );
        });

        const engAny = engine as unknown as {
          store: BotStateStore;
          settings: typeof DEFAULT_BOT_SETTINGS;
        };
        engAny.store = store;
        engAny.settings = {
          ...DEFAULT_BOT_SETTINGS,
          homeCwd: tmpDir,
          memoryFilePath: path.join(tmpDir, "MEMORY.md"),
          voiceAlertEnabled: true,
          voiceAlertBaseUrl: baseUrl,
          voiceAlertToken: "tok_engine_test",
          voiceAlertApprovalEscalateMin: 5,
          voiceAlertAutoOnCriticalError: false,
        };

        // First scan -> dials ONLY apr_high_old
        const count1 = await engine.escalateTimedOutHighRiskApprovals(now);
        assert.equal(count1, 1);
        assert.equal(captured.length, 1);
        assert.equal(captured[0].body?.dedup_key, "sentinel:apr_high_old");
        assert.equal(captured[0].body?.severity, "critical");
        assert.equal(captured[0].body?.bypass_mute, false);
        assert.equal(captured[0].body?.dry_run, false);
        assert.equal("slot" in (captured[0].body ?? {}), false);

        // Second scan -> MUST NOT re-dial apr_high_old
        const count2 = await engine.escalateTimedOutHighRiskApprovals(now + 60_000);
        assert.equal(count2, 0);
        assert.equal(captured.length, 1);

        // Critical error auto-escalation disabled by default -> null, 0 calls
        const critDisabled = await engine.maybeEscalateCriticalErrorVoiceAlert(
          { dedupKey: "critical:agt_1", title: "网关崩溃", message: "服务不可用" },
          now,
        );
        assert.equal(critDisabled, null);
        assert.equal(captured.length, 1);

        // Enable critical error auto-escalation -> dials once and suppresses repeat within 600s
        engAny.settings = { ...engAny.settings, voiceAlertAutoOnCriticalError: true };
        const crit1 = await engine.maybeEscalateCriticalErrorVoiceAlert(
          { dedupKey: "critical:agt_1", title: "网关崩溃", message: "服务不可用" },
          now,
        );
        assert.equal(crit1?.ok, true);
        assert.equal(captured.length, 2);
        const crit2 = await engine.maybeEscalateCriticalErrorVoiceAlert(
          { dedupKey: "critical:agt_1", title: "网关崩溃", message: "服务不可用" },
          now + 120_000,
        );
        assert.equal(crit2, null);
        assert.equal(captured.length, 2);
      },
    );
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-082: paseo_bot_voice_alert tool is dynamically injected ONLY when voiceAlertEnabled=true and keeps core tools pinned at top", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t082-tools-"));
  const engine = new ProactiveEngine();
  try {
    const store = new BotStateStore(tmpDir);
    const engAny = engine as unknown as {
      store: BotStateStore;
      settings: typeof DEFAULT_BOT_SETTINGS;
    };
    engAny.store = store;
    engAny.settings = {
      ...DEFAULT_BOT_SETTINGS,
      homeCwd: tmpDir,
      memoryFilePath: path.join(tmpDir, "MEMORY.md"),
      voiceAlertEnabled: false,
    };

    const hooks = new Map<
      string,
      (
        event: {
          request: {
            purpose: string;
            cwd: string;
            background: boolean;
            labels: Record<string, string>;
            tools: Array<{ name: string }>;
            metadata?: Record<string, unknown>;
            appendSystemPrompt?: string[];
          };
        },
        ctx: { paseo: PaseoApi },
      ) => Promise<{ tools?: Array<{ name: string }> } | undefined>
    >();
    const fakeServer = {
      addHook: (name: string, fn: never) => {
        hooks.set(name, fn);
        return () => hooks.delete(name);
      },
    } as unknown as PluginServerContext;
    registerBotAgentTools(fakeServer, engine);

    const openBefore = hooks.get("agent.open.before")!;
    assert.ok(openBefore);

    const makeReq = (labels: Record<string, string>) => ({
      request: {
        purpose: "session",
        cwd: tmpDir,
        background: true,
        labels,
        tools: [],
      },
    });
    const fakeCtx = { paseo: {} as PaseoApi };

    // Disabled -> 0 voice alert tool on butler-general, scout, native schedule
    const genOff = await openBefore(makeReq({ "paseo-bot/role": "butler-general" }), fakeCtx);
    const genOffNames = (genOff?.tools ?? []).map((t) => t.name);
    assert.equal(genOffNames.includes("paseo_bot_voice_alert"), false);

    const scoutOff = await openBefore(makeReq({ "paseo-bot/role": "scout" }), fakeCtx);
    assert.equal((scoutOff?.tools ?? []).some((t) => t.name === "paseo_bot_voice_alert"), false);

    // Enabled -> dynamically injected, while core 4 tools stay pinned at top of butler-general
    engAny.settings = { ...engAny.settings, voiceAlertEnabled: true };
    const genOn = await openBefore(makeReq({ "paseo-bot/role": "butler-general" }), fakeCtx);
    const genOnNames = (genOn?.tools ?? []).map((t) => t.name);
    assert.equal(genOnNames.includes("paseo_bot_voice_alert"), true);
    assert.deepEqual(genOnNames.slice(0, 4), [
      "paseo_bot_list_projects",
      "paseo_bot_handoff_to_project_lead",
      "paseo_bot_request_approval",
      "paseo_bot_read_webpage",
    ]);

    const scoutOn = await openBefore(makeReq({ "paseo-bot/role": "scout" }), fakeCtx);
    assert.equal((scoutOn?.tools ?? []).some((t) => t.name === "paseo_bot_voice_alert"), true);

    const schedOn = await openBefore(
      makeReq({ "paseo.schedule-id": "sched_nonexistent_test", "paseo.schedule-run": "1" }),
      fakeCtx,
    );
    assert.equal((schedOn?.tools ?? []).some((t) => t.name === "paseo_bot_voice_alert"), true);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
