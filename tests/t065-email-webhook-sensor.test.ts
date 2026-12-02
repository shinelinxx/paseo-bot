import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProactiveEngine } from "../server/engine.ts";
import {
  WEBHOOK_SENSOR_READY_NOTE,
  WEBHOOK_SENSOR_UNCONFIGURED_NOTE,
  computeWebhookEmailId,
  isEmailForwardingConfirmation,
  normalizeEventSensorState,
  reconcileEventSensorsWithDefaults,
  verifyWebhookEmailSecret,
  type EventSensorAdapter,
} from "../server/sensors.ts";
import { BotStateStore } from "../server/storage.ts";
import { EventSensorStateSchema } from "../shared/contracts.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

interface WorkerTemplateExports {
  extractPlainTextSnippet: (rawEmailText: string, maxChars?: number) => string;
  isAllowedForwarder: (envelopeFrom: string, allowedListRaw: string) => boolean;
}

const workerTemplatePath = "../examples/cloudflare-email-worker/worker.mjs";
const { extractPlainTextSnippet, isAllowedForwarder } = (await import(
  workerTemplatePath
)) as WorkerTemplateExports;

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test("T-065: legacy state.json sensors without `mode` default cleanly to `poll`", () => {
  const parsed = EventSensorStateSchema.parse({
    id: "sensor_gmail",
    kind: "gmail",
    name: "Gmail",
    enabled: true,
    pollIntervalSec: 300,
    availability: "ready",
    seenIds: ["m1"],
    muteRules: [],
    checkedCount: 2,
    filteredCount: 1,
    notifiedCount: 1,
  });
  assert.equal(parsed.mode, "poll");

  const normalized = normalizeEventSensorState({
    id: "sensor_gmail",
    kind: "gmail",
    name: "Gmail",
  });
  assert.equal(normalized.mode, "poll");

  const reconciled = reconcileEventSensorsWithDefaults([
    {
      id: "sensor_gmail",
      kind: "gmail",
      name: "Gmail",
      mode: "webhook",
      enabled: true,
      pollIntervalSec: 300,
      availability: "ready",
      seenIds: [],
      muteRules: [],
      checkedCount: 0,
      filteredCount: 0,
      notifiedCount: 0,
    },
  ]);
  const gmail = reconciled.find((s) => s.id === "sensor_gmail");
  const qq = reconciled.find((s) => s.id === "sensor_qq_email");
  assert.equal(gmail?.mode, "webhook");
  assert.equal(qq?.mode, "poll");
});

test("T-065: webhook-mode sensor skips local CLI probe and polling completely", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t065-zero-poll-"));
  const store = new BotStateStore(dir);
  let probeCalls = 0;
  let fetchCalls = 0;

  const mockGmailAdapter: EventSensorAdapter = {
    id: "sensor_gmail",
    kind: "gmail",
    defaultName: "Gmail",
    defaultPollIntervalSec: 300,
    async probe() {
      probeCalls += 1;
      return { availability: "unconfigured", note: "should not be called in webhook mode" };
    },
    async fetchRecent() {
      fetchCalls += 1;
      return [];
    },
  };

  const engine = new ProactiveEngine({
    store,
    sensorAdapters: new Map([["gmail", mockGmailAdapter]]),
  });

  try {
    await engine.start(
      { addHook: () => () => undefined } as never,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: dir,
            memoryFilePath: path.join(dir, "MEMORY.md"),
            webhookEnabled: false,
            webhookSecret: "",
            channelBridgeInboundToken: "",
            desktopNotify: false,
          },
        }),
        subscribe: () => () => undefined,
      } as never,
    );

    // Switch to webhook mode while webhook is disabled -> unconfigured, 0 CLI calls
    const updated1 = await engine.updateEventSensor({
      id: "sensor_gmail",
      mode: "webhook",
      enabled: true,
    });
    assert.equal(updated1.mode, "webhook");
    assert.equal(updated1.availability, "unconfigured");
    assert.equal(updated1.availabilityNote, WEBHOOK_SENSOR_UNCONFIGURED_NOTE);

    // Probing & evaluating webhook sensor must NEVER invoke local adapter
    const probeBefore = probeCalls;
    await engine.probeEventSensors("sensor_gmail");
    const evalRes = await engine.evaluateEventSensor("sensor_gmail");
    assert.equal(evalRes.ok, true);
    assert.equal(probeCalls, probeBefore);
    assert.equal(fetchCalls, 0);
  } finally {
    engine.stop();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
});

test("T-065: verifyWebhookEmailSecret fails closed on empty secret and supports Bearer or X-Paseo-Webhook-Secret", () => {
  assert.equal(
    verifyWebhookEmailSecret("Bearer abc", undefined, {
      webhookSecret: "",
      channelBridgeInboundToken: "",
    }).statusCode,
    503,
  );
  assert.equal(
    verifyWebhookEmailSecret(undefined, undefined, {
      webhookSecret: "sec-123",
    }).statusCode,
    401,
  );
  assert.equal(
    verifyWebhookEmailSecret("Bearer wrong", undefined, {
      webhookSecret: "sec-123",
    }).statusCode,
    401,
  );
  assert.equal(
    verifyWebhookEmailSecret("Bearer sec-123", undefined, {
      webhookSecret: "sec-123",
    }).ok,
    true,
  );
  assert.equal(
    verifyWebhookEmailSecret(undefined, "sec-123", {
      webhookSecret: "sec-123",
    }).ok,
    true,
  );
  // Fallback to channelBridgeInboundToken when webhookSecret is blank
  assert.equal(
    verifyWebhookEmailSecret("Bearer bridge-tok", undefined, {
      webhookSecret: "",
      channelBridgeInboundToken: "bridge-tok",
    }).ok,
    true,
  );
});

test("T-065: POST /api/sensors/email end-to-end auth, 64KB cap, dedup, L0 filter, forwarding confirmation fast-path, and async L1 triage", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-t065-http-"));
  const store = new BotStateStore(dir);
  const port = await getFreePort();
  const secret = "test-webhook-secret-t065";
  let l1Calls = 0;

  const engine = new ProactiveEngine({
    store,
    sensorTriageRunner: async (prompt) => {
      l1Calls += 1;
      const id = prompt.includes("mail_first_important") ? "mail_first_important" : "mail_1";
      return JSON.stringify([
        {
          id,
          action: "notify",
          reason: "domain_renewal",
          bubble: "收到一封重要账单续费提醒，请留意扣款日期。",
        },
      ]);
    },
  });

  try {
    await engine.start(
      { addHook: () => () => undefined } as never,
      {
        read: async () => ({
          status: "ready" as const,
          values: {
            ...DEFAULT_BOT_SETTINGS,
            homeCwd: dir,
            memoryFilePath: path.join(dir, "MEMORY.md"),
            webhookEnabled: true,
            webhookPort: port,
            webhookSecret: secret,
            desktopNotify: false,
            channelBridgeEnabled: false,
          },
        }),
        subscribe: () => () => undefined,
      } as never,
    );

    const url = `http://127.0.0.1:${port}/api/sensors/email`;

    // 1. Unauthorized -> 401
    const unauth = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "a@example.com", subject: "Hi", snippet: "Body" }),
    });
    assert.equal(unauth.status, 401);

    // 2. Invalid JSON -> 400
    const badJson = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: "{not-json",
    });
    assert.equal(badJson.status, 400);

    // 3. Oversized payload (> 64KB) -> 413
    const huge = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        from: "a@example.com",
        subject: "Huge",
        snippet: "x".repeat(70 * 1024),
      }),
    });
    assert.equal(huge.status, 413);

    // 4. Sensor disabled by default -> 202 ignored_disabled
    const disabledResp = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-paseo-webhook-secret": secret,
      },
      body: JSON.stringify({
        id: "mail_disabled_1",
        from: "billing@example.com",
        subject: "Invoice ready",
        snippet: "Your invoice is ready.",
      }),
    });
    assert.equal(disabledResp.status, 202);
    const disabledJson = (await disabledResp.json()) as { status: string };
    assert.equal(disabledJson.status, "ignored_disabled");
    assert.equal(l1Calls, 0);

    // Enable sensor_gmail in webhook mode -> immediately ready
    const enabledSensor = await engine.updateEventSensor({
      id: "sensor_gmail",
      mode: "webhook",
      enabled: true,
    });
    assert.equal(enabledSensor.availability, "ready");
    assert.equal(enabledSensor.availabilityNote, WEBHOOK_SENSOR_READY_NOTE);

    // 5. First email in real-time webhook mode is NOT swallowed -> 202 queued -> async L1 notifies
    const firstResp = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        id: "mail_first_important",
        from: "billing@cloud.example.com",
        subject: "Domain renewal due tomorrow",
        snippet: "Your domain example.com will auto-renew tomorrow for $12.99.",
      }),
    });
    assert.equal(firstResp.status, 202);
    const firstJson = (await firstResp.json()) as { status: string; id: string };
    assert.equal(firstJson.status, "queued");
    assert.equal(firstJson.id, "mail_first_important");

    await engine.flushPendingWebhookTriage();
    assert.equal(l1Calls, 1);

    // 6. Duplicate id -> 200 duplicate, no extra L1 call
    const dupResp = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        id: "mail_first_important",
        from: "billing@cloud.example.com",
        subject: "Domain renewal due tomorrow",
        snippet: "Duplicate delivery.",
      }),
    });
    assert.equal(dupResp.status, 200);
    const dupJson = (await dupResp.json()) as { status: string };
    assert.equal(dupJson.status, "duplicate");
    assert.equal(l1Calls, 1);

    // 7. L0 noise (OTP) -> 200 filtered_l0, 0 extra L1 calls
    const otpResp = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        id: "mail_otp_1",
        from: "noreply@auth.example.com",
        subject: "Your login verification code",
        snippet: "Your one-time verification code is 842910. It expires in 5 minutes.",
      }),
    });
    assert.equal(otpResp.status, 200);
    const otpJson = (await otpResp.json()) as { status: string; reason: string };
    assert.equal(otpJson.status, "filtered_l0");
    assert.equal(otpJson.reason, "l0_otp");
    assert.equal(l1Calls, 1);

    // 8. Gmail Forwarding Confirmation fast-path -> bypasses L0 OTP & L1, notifies directly with code + link
    const confirmResp = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        from: "forwarding-noreply@google.com",
        subject: "Gmail Forwarding Confirmation - Receive Mail from you@gmail.com (#987654321)",
        snippet:
          "Confirmation code: 987654321. Click the link below to confirm: https://mail-settings.google.com/mail/vf-demo-token",
      }),
    });
    assert.equal(confirmResp.status, 202);
    const confirmJson = (await confirmResp.json()) as { status: string };
    assert.equal(confirmJson.status, "notified_confirmation");
    assert.equal(l1Calls, 1, "Forwarding confirmation should bypass L1 directly");

    const state = store.get();
    const confirmMsg = state.messages.find((m) => m.text.includes("987654321"));
    assert.ok(confirmMsg, "Forwarding confirmation bubble with code should appear in chat stream");
    assert.ok(confirmMsg.text.includes("https://mail-settings.google.com/mail/vf-demo-token"));

    const gmailState = state.sensors.find((s) => s.id === "sensor_gmail");
    assert.equal(gmailState?.notifiedCount, 2);
    assert.equal(gmailState?.filteredCount, 1);
  } finally {
    engine.stop();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
});

test("T-065: helper functions and sanitized Cloudflare Email Worker template behave safely", () => {
  const detId1 = computeWebhookEmailId({
    from: "a@example.com",
    subject: "Subj",
    date: "2026-12-01T10:00:00Z",
    snippet: "Hello world",
  });
  const detId2 = computeWebhookEmailId({
    from: "a@example.com",
    subject: "Subj",
    date: "2026-12-01T10:00:00Z",
    snippet: "Hello world",
  });
  assert.equal(detId1, detId2);
  assert.ok(detId1.startsWith("wh_"));

  assert.equal(
    isEmailForwardingConfirmation({
      from: "forwarding-noreply@google.com",
      subject: "Gmail Forwarding Confirmation",
      snippet: "Confirmation code: 123456",
    }),
    true,
  );

  // Worker allowlist tests (fail-closed)
  assert.equal(isAllowedForwarder("you@gmail.com", ""), false);
  assert.equal(isAllowedForwarder("you@gmail.com", "you@gmail.com"), true);
  assert.equal(
    isAllowedForwarder("you+caf_=inbox=example.com@gmail.com", "you@gmail.com"),
    true,
  );
  assert.equal(isAllowedForwarder("forwarding-noreply@google.com", "you@gmail.com"), true);
  assert.equal(isAllowedForwarder("spammer@evil.example.org", "you@gmail.com"), false);

  // Worker multipart MIME extraction (prefers text/plain, ignores attachment)
  const sampleMime = [
    'Content-Type: multipart/mixed; boundary="mix_123"',
    "",
    "--mix_123",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Your cloud bill of $19.00 is due on Dec 5.",
    "--mix_123",
    'Content-Type: application/pdf; name="invoice.pdf"',
    "Content-Disposition: attachment; filename=invoice.pdf",
    "Content-Transfer-Encoding: base64",
    "",
    "JVBERi0xLjQK",
    "--mix_123--",
  ].join("\r\n");

  const extracted = extractPlainTextSnippet(sampleMime, 1200);
  assert.equal(extracted, "Your cloud bill of $19.00 is due on Dec 5.");
});
