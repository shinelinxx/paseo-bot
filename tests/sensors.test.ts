import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BotSnapshotSchema, type EventSensorKind } from "../shared/contracts.ts";
import { ProactiveEngine } from "../server/engine.ts";
import {
  applySensorWatermarkAndL0Filter,
  buildSensorProactiveBubbles,
  classifyL0EmailNoise,
  MAX_SENSOR_SEEN_IDS,
  parseEmailTriageResponse,
  parseGmailCliMessages,
  parseQqEmailListPayload,
  sanitizeSensorDiagnostic,
  type EventSensorAdapter,
  type SensorMailEvent,
} from "../server/sensors.ts";
import { BotStateStore } from "../server/storage.ts";

async function createTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-sensors-test-"));
}

test("Legacy state.json without sensors loads cleanly with disabled defaults", async () => {
  const dir = await createTempDir();
  const statePath = path.join(dir, "state.json");
  await fs.writeFile(
    statePath,
    JSON.stringify({
      chiefAgentId: null,
      triggers: [],
      feed: [],
      approvals: [],
      workers: [],
    }),
    "utf8",
  );

  const store = new BotStateStore(dir);
  const loaded = await store.load();

  assert.equal(loaded.sensors.length, 2);
  assert.deepEqual(
    loaded.sensors.map((s) => ({ id: s.id, kind: s.kind, enabled: s.enabled })),
    [
      { id: "sensor_gmail", kind: "gmail", enabled: false },
      { id: "sensor_qq_email", kind: "qq_email", enabled: false },
    ],
  );

  const engine = new ProactiveEngine({ store });
  const snap = await engine.getSnapshot({ includeMemory: false });
  const parsed = BotSnapshotSchema.parse(snap);
  assert.equal(parsed.sensors.length, 2);
  assert.equal(parsed.sensors[0].enabled, false);
});

test("Stage 1 first-run watermark establishes baseline with 0 notifications and 0 candidates", () => {
  const fetched: SensorMailEvent[] = [
    { id: "m_105", from: "billing@aws.com", subject: "AWS Invoice", snippet: "$42 charged" },
    { id: "m_104", from: "boss@company.com", subject: "Urgent review", snippet: "Please reply" },
  ];

  const res = applySensorWatermarkAndL0Filter(
    { watermark: undefined, seenIds: [], muteRules: [] },
    fetched,
    "2026-11-29T10:00:00.000Z",
  );

  assert.equal(res.initialWatermarkInitialized, true);
  assert.equal(res.watermark, "m_105");
  assert.deepEqual(res.seenIds, ["m_105", "m_104"]);
  assert.equal(res.candidates.length, 0);
  assert.equal(res.l0FilteredCount, 0);
});

test("L0 filter drops OTP, promo, muteRules and seenIds while protecting high-value billing/security mail", () => {
  const otpMail: SensorMailEvent = {
    id: "m_otp",
    from: "no-reply@service.com",
    subject: "您的登录验证码为 839201",
    snippet: "5分钟内有效，请勿泄露验证码",
  };
  const promoMail: SensorMailEvent = {
    id: "m_promo",
    from: "newsletter@shop.example",
    subject: "限时优惠 50% OFF 促销周刊",
    snippet: "点击退订 unsubscribe",
  };
  const mutedMail: SensorMailEvent = {
    id: "m_muted",
    from: "alerts@old-domain.cn",
    subject: "old-domain.cn 续费提醒",
    snippet: "即将到期",
  };
  const invoiceNoreply: SensorMailEvent = {
    id: "m_invoice",
    from: "no-reply@cloudflare.com",
    subject: "Invoice #8821 - Payment receipt",
    snippet: "Your card was charged $20.00. Manage preferences / unsubscribe",
  };
  const securityWithCode: SensorMailEvent = {
    id: "m_sec",
    from: "no-reply@accounts.google.com",
    subject: "安全告警：检测到异地登录尝试",
    snippet: "如非本人操作请立即修改密码（验证码 123456）",
  };

  assert.equal(classifyL0EmailNoise(otpMail, []), "l0_otp");
  assert.equal(classifyL0EmailNoise(promoMail, []), "l0_marketing_sender");
  assert.equal(classifyL0EmailNoise(mutedMail, ["old-domain.cn"]), "mute_rule:old-domain.cn");
  assert.equal(classifyL0EmailNoise(invoiceNoreply, []), null);
  assert.equal(classifyL0EmailNoise(securityWithCode, []), null);

  const existingSeen = Array.from({ length: MAX_SENSOR_SEEN_IDS }, (_, i) => `old_${i}`);
  const stage1 = applySensorWatermarkAndL0Filter(
    {
      watermark: "old_0",
      seenIds: existingSeen,
      muteRules: ["old-domain.cn"],
    },
    [otpMail, promoMail, mutedMail, invoiceNoreply, securityWithCode, { ...invoiceNoreply, id: "old_0" }],
  );

  assert.equal(stage1.initialWatermarkInitialized, false);
  assert.equal(stage1.l0FilteredCount, 3);
  assert.deepEqual(
    stage1.candidates.map((c) => c.id),
    ["m_invoice", "m_sec"],
  );
  assert.equal(stage1.seenIds.length, MAX_SENSOR_SEEN_IDS);
  assert.equal(stage1.seenIds[0], "m_otp");
});

test("L1 triage parser handles fenced JSON, rejects garbage, and merges 3+ notifies into 1 digest bubble", () => {
  const allowed = new Set(["e1", "e2", "e3", "e4"]);
  const fenced = [
    "```json",
    JSON.stringify([
      { id: "e1", action: "notify", reason: "invoice", bubble: "Cloudflare 刚扣费 **$20**。" },
      { id: "e2", action: "notify", reason: "expiry", bubble: "域名 **example.com** 还有 7 天到期。" },
      { id: "e3", action: "notify", reason: "security", bubble: "GitHub 检测到一次新设备登录。" },
      { id: "e4", action: "ignore", reason: "newsletter" },
      { id: "hallucinated", action: "notify", reason: "fake", bubble: "should be ignored" },
    ]),
    "```",
  ].join("\n");

  const decisions = parseEmailTriageResponse(fenced, allowed);
  assert.ok(decisions);
  assert.equal(decisions.length, 4);

  const eventsById = new Map<string, SensorMailEvent>([
    ["e1", { id: "e1", from: "billing@cf.com", subject: "Invoice", snippet: "" }],
    ["e2", { id: "e2", from: "renew@registrar.com", subject: "Expiry", snippet: "" }],
    ["e3", { id: "e3", from: "noreply@github.com", subject: "New login", snippet: "" }],
  ]);

  const merged = buildSensorProactiveBubbles("Gmail", decisions, eventsById, "Shine");
  assert.equal(merged.length, 1);
  assert.match(merged[0].text, /Shine，Gmail刚收到 \*\*3 封\*\*值得留意的邮件/);
  assert.equal(merged[0].eventIds.length, 3);

  assert.equal(parseEmailTriageResponse("sorry I cannot parse this", allowed), null);
});

test("ProactiveEngine sensor pipeline: watermark -> L0/L1 triage -> proactive bubble -> muteRule -> fail-silent", async () => {
  const dir = await createTempDir();
  const store = new BotStateStore(dir);

  let inboxBatch: SensorMailEvent[] = [
    { id: "g_1", from: "old@example.com", subject: "Historical mail", snippet: "old content" },
  ];
  let triageCalls = 0;
  let triageResponder = async (_prompt: string) =>
    JSON.stringify([
      {
        id: "g_bill",
        action: "notify",
        reason: "billing",
        bubble: "Stripe 刚发来本月账单，扣费 **$19.00**，建议核对一下。",
      },
    ]);

  const mockGmail: EventSensorAdapter = {
    id: "sensor_gmail",
    kind: "gmail",
    defaultName: "Gmail",
    defaultPollIntervalSec: 300,
    async probe() {
      return { availability: "ready", note: "已就绪" };
    },
    async fetchRecent() {
      return inboxBatch;
    },
  };
  const mockQq: EventSensorAdapter = {
    id: "sensor_qq_email",
    kind: "qq_email",
    defaultName: "QQ 邮箱",
    defaultPollIntervalSec: 300,
    async probe() {
      return { availability: "unconfigured", note: "未检测到本机 QQ 邮箱配置" };
    },
    async fetchRecent() {
      return [];
    },
  };

  const adapters = new Map<EventSensorKind, EventSensorAdapter>([
    ["gmail", mockGmail],
    ["qq_email", mockQq],
  ]);

  const engine = new ProactiveEngine({
    store,
    sensorAdapters: adapters,
    sensorTriageRunner: async (prompt) => {
      triageCalls += 1;
      return triageResponder(prompt);
    },
  });

  // 1. Probe availability (no notifications)
  const probed = await engine.probeEventSensors();
  assert.equal(probed.find((s) => s.id === "sensor_gmail")?.availability, "ready");
  assert.equal(probed.find((s) => s.id === "sensor_qq_email")?.availability, "unconfigured");
  assert.equal(store.get().messages.length, 0);

  // 2. First poll: watermark baseline only (0 L1 calls, 0 bubbles)
  const firstRun = await engine.evaluateEventSensor("sensor_gmail");
  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.initialWatermark, true);
  assert.equal(triageCalls, 0);
  assert.equal(store.get().messages.length, 0);

  // 3. Second poll: 1 OTP noise + 1 billing email -> L0 drops OTP, L1 emits 1 proactive short bubble
  inboxBatch = [
    { id: "g_otp", from: "no-reply@site.com", subject: "Verification code 991200", snippet: "OTP" },
    { id: "g_bill", from: "billing@stripe.com", subject: "Your Stripe Invoice", snippet: "$19.00" },
    { id: "g_1", from: "old@example.com", subject: "Historical mail", snippet: "old content" },
  ];
  const secondRun = await engine.evaluateEventSensor("sensor_gmail");
  assert.equal(secondRun.ok, true);
  assert.equal(secondRun.l0Filtered, 1);
  assert.equal(secondRun.notified, 1);
  assert.equal(triageCalls, 1);

  const proactiveMsgs = store.get().messages.filter((m) => m.kind === "proactive");
  assert.equal(proactiveMsgs.length, 1);
  assert.equal(proactiveMsgs[0].triggerId, "sensor_gmail");
  assert.equal(proactiveMsgs[0].triggerName, "Gmail");
  assert.match(proactiveMsgs[0].text, /Stripe/);

  // 4. One-sentence mute closure: add muteRule -> subsequent mail from stripe.com filtered at L0 (0 Token)
  const updatedSensor = await engine.updateEventSensor({
    id: "sensor_gmail",
    addMuteRule: "stripe.com",
  });
  assert.deepEqual(updatedSensor.muteRules, ["stripe.com"]);

  inboxBatch = [
    { id: "g_bill_2", from: "billing@stripe.com", subject: "Next Invoice", snippet: "$19.00" },
    ...inboxBatch,
  ];
  const thirdRun = await engine.evaluateEventSensor("sensor_gmail");
  assert.equal(thirdRun.ok, true);
  assert.equal(thirdRun.l0Filtered, 1);
  assert.equal(thirdRun.notified, 0);
  assert.equal(triageCalls, 1); // Still 1: 0 Token used!

  // 5. L1 failure must fail-silent without dumping raw email into chat stream
  triageResponder = async () => {
    throw new Error("L1 timeout with token=secret_xyz https://accounts.google.com/o/oauth2?state=abc");
  };
  inboxBatch = [
    { id: "g_new_human", from: "alice@partner.io", subject: "Contract update", snippet: "Can we talk?" },
    ...inboxBatch,
  ];
  const fourthRun = await engine.evaluateEventSensor("sensor_gmail");
  assert.equal(fourthRun.ok, false);
  assert.equal(fourthRun.notified, 0);
  assert.equal(store.get().messages.filter((m) => m.kind === "proactive").length, 1);
  const sensorAfterFail = store.get().sensors.find((s) => s.id === "sensor_gmail");
  assert.ok(sensorAfterFail?.lastError);
  assert.ok(!sensorAfterFail.lastError.includes("secret_xyz"));
  assert.ok(!sensorAfterFail.lastError.includes("accounts.google.com"));
});

test("Adapter payload parsers and diagnostic sanitizer work accurately", () => {
  const gmailEvents = parseGmailCliMessages(
    JSON.stringify({
      messages: [
        {
          id: "18f01a",
          from: "Cloudflare <billing@cloudflare.com>",
          subject: "Receipt",
          snippet: "Paid $20",
          date: "2026-11-29",
          labelIds: ["INBOX", "UNREAD"],
        },
      ],
    }),
  );
  assert.equal(gmailEvents.length, 1);
  assert.equal(gmailEvents[0].id, "18f01a");
  assert.deepEqual(gmailEvents[0].labels, ["INBOX", "UNREAD"]);

  const qqEvents = parseQqEmailListPayload({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          messages: [
            {
              message_ref: "INBOX:4201",
              from: { name: "阿里云", address: "notice@aliyun.com" },
              subject: "域名即将到期提醒",
              snippet: "您的域名将于7天后到期",
              date: "2026-11-29T08:00:00Z",
            },
          ],
        }),
      },
    ],
  });
  assert.equal(qqEvents.length, 1);
  assert.equal(qqEvents[0].id, "INBOX:4201");
  assert.equal(qqEvents[0].from, "阿里云 <notice@aliyun.com>");

  const safeDiag = sanitizeSensorDiagnostic(
    "Auth failed bearer=eyJ12345 url https://oauth.example.com/auth?code=999",
  );
  assert.ok(!safeDiag.includes("eyJ12345"));
  assert.ok(!safeDiag.includes("code=999"));
});
