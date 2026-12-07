import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ProactiveEngine } from "../server/engine.ts";
import {
  evaluateWorkerTurnForStream,
  hasUrgentIncidentOrAlertSignal,
} from "../server/router.ts";
import {
  DEFAULT_EMAIL_DEDUP_WINDOW_MS,
  RecentEmailDedupWindow,
  isUrgentRiskEscalationEmail,
  type SensorMailEvent,
} from "../server/sensors.ts";
import { BotStateStore } from "../server/storage.ts";
import { DEFAULT_BOT_SETTINGS } from "../shared/settings.ts";

test("T-081: RecentEmailDedupWindow suppresses related same-sender/same-topic emails within 10m and resets after window", () => {
  const win = new RecentEmailDedupWindow(DEFAULT_EMAIL_DEDUP_WINDOW_MS);
  const t0 = Date.parse("2026-12-06T02:00:00.000Z");

  // First binding notification enters
  const r1 = win.checkAndRecord(
    "sensor_gmail",
    {
      id: "mail_bind_1",
      from: "Acme Account <no-reply@acme.example.com>",
      subject: "【Acme】邮箱绑定确认提醒",
      snippet: "您正在申请绑定安全邮箱，请确认操作。",
    },
    t0,
  );
  assert.equal(r1.suppressed, false);

  // 3 minutes later: same sender/org sends binding success notice -> suppressed (0 Token)
  const r2 = win.checkAndRecord(
    "sensor_gmail",
    {
      id: "mail_bind_2",
      from: "Acme Security <security@mail.acme.example.com>",
      subject: "【Acme】邮箱绑定成功通知",
      snippet: "您的安全邮箱已绑定成功。",
    },
    t0 + 3 * 60_000,
  );
  assert.equal(r2.suppressed, true);
  assert.equal(r2.reason, "l0_window_dedup");
  assert.equal(r2.matchedEventId, "mail_bind_1");

  // Unrelated public-domain sender (two different gmail users) -> NEVER falsely merged
  const p1 = win.checkAndRecord(
    "sensor_gmail",
    {
      id: "mail_pub_1",
      from: "Alice <alice@gmail.com>",
      subject: "项目周会纪要",
      snippet: "附上本周会议纪要。",
    },
    t0 + 4 * 60_000,
  );
  const p2 = win.checkAndRecord(
    "sensor_gmail",
    {
      id: "mail_pub_2",
      from: "Bob <bob@gmail.com>",
      subject: "周末聚餐安排",
      snippet: "周六晚上 7 点见。",
    },
    t0 + 5 * 60_000,
  );
  assert.equal(p1.suppressed, false);
  assert.equal(p2.suppressed, false);

  // After 10 minutes + 1s: same sender/topic is allowed again
  const r3 = win.checkAndRecord(
    "sensor_gmail",
    {
      id: "mail_bind_3",
      from: "Acme Account <no-reply@acme.example.com>",
      subject: "【Acme】邮箱绑定成功通知",
      snippet: "新的绑定周期通知。",
    },
    t0 + DEFAULT_EMAIL_DEDUP_WINDOW_MS + 1_000,
  );
  assert.equal(r3.suppressed, false);

  // Batch deduplication suppresses duplicate follow-ups in one poll
  const batch: SensorMailEvent[] = [
    {
      id: "b1",
      from: "billing@cloud.example.com",
      subject: "Cloud 账户账单通知",
      snippet: "本月账单已生成。",
    },
    {
      id: "b2",
      from: "billing@cloud.example.com",
      subject: "Cloud 账户账单确认提醒",
      snippet: "本月账单确认信息。",
    },
  ];
  const batchRes = win.deduplicateBatch("sensor_qq_email", batch, t0 + 20 * 60_000);
  assert.equal(batchRes.kept.length, 1);
  assert.equal(batchRes.kept[0].id, "b1");
  assert.equal(batchRes.suppressed.length, 1);
  assert.equal(batchRes.suppressed[0].event.id, "b2");
});

test("T-081: Urgent risk escalations and forwarding confirmations NEVER get swallowed by 10m dedup window", () => {
  const win = new RecentEmailDedupWindow(DEFAULT_EMAIL_DEDUP_WINDOW_MS);
  const t0 = Date.parse("2026-12-06T02:00:00.000Z");

  // Initial routine notification from broker/service
  const first = win.checkAndRecord(
    "sensor_gmail",
    {
      id: "mail_normal_1",
      from: "alerts@broker.example.com",
      subject: "账户状态通知",
      snippet: "您的账户设置已更新。",
    },
    t0,
  );
  assert.equal(first.suppressed, false);

  // 2 minutes later: urgent risk escalations from the EXACT same sender MUST bypass dedup
  const riskCases = [
    {
      id: "risk_margin",
      from: "alerts@broker.example.com",
      subject: "账户追保与强平风险预警",
      snippet: "保证金不足，请在规定时间内补足以避免强制平仓。",
    },
    {
      id: "risk_freeze",
      from: "alerts@broker.example.com",
      subject: "账户已被冻结通知",
      snippet: "检测到异常操作，账户交易权限已受限。",
    },
    {
      id: "risk_login",
      from: "alerts@broker.example.com",
      subject: "异地异常登录安全告警",
      snippet: "如非本人操作请立即冻结账户。",
    },
  ];
  for (const riskMail of riskCases) {
    assert.equal(isUrgentRiskEscalationEmail(riskMail), true);
    const res = win.checkAndRecord("sensor_gmail", riskMail, t0 + 2 * 60_000);
    assert.equal(res.suppressed, false, `Risk email ${riskMail.id} must NEVER be suppressed`);
    assert.equal(res.bypassedRisk, true);
  }

  // Forwarding confirmation emails MUST also bypass dedup even if repeated
  const fwd1 = win.checkAndRecord(
    "sensor_gmail",
    {
      id: "fwd_1",
      from: "forwarding-noreply@google.com",
      subject: "Gmail Forwarding Confirmation - Receive Mail from you@example.com (#123456789)",
      snippet: "Confirmation code: 123456789",
    },
    t0 + 3 * 60_000,
  );
  const fwd2 = win.checkAndRecord(
    "sensor_gmail",
    {
      id: "fwd_2",
      from: "forwarding-noreply@google.com",
      subject: "Gmail Forwarding Confirmation - Receive Mail from you@example.com (#987654321)",
      snippet: "Confirmation code: 987654321",
    },
    t0 + 4 * 60_000,
  );
  assert.equal(fwd1.suppressed, false);
  assert.equal(fwd2.suppressed, false);
});

test("T-081: ProactiveEngine.ingestWebhookEmail deduplicates 2nd same-sender/topic email at 0 Token while passing urgent risk", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t081-webhook-"));
  const engine = new ProactiveEngine();
  try {
    const store = new BotStateStore(tmpDir);
    await store.mutate((draft) => {
      const gmail = draft.sensors.find((s) => s.id === "sensor_gmail");
      if (gmail) {
        gmail.mode = "webhook";
        gmail.enabled = true;
        gmail.availability = "ready";
      }
    });

    let l1Calls = 0;
    const engAny = engine as unknown as {
      store: BotStateStore;
      settings: typeof DEFAULT_BOT_SETTINGS;
      runSensorL1Triage: (prompt: string) => Promise<string>;
    };
    engAny.store = store;
    engAny.settings = {
      ...DEFAULT_BOT_SETTINGS,
      homeCwd: tmpDir,
      memoryFilePath: path.join(tmpDir, "MEMORY.md"),
      desktopNotify: false,
    };
    engAny.runSensorL1Triage = async () => {
      l1Calls += 1;
      return JSON.stringify([
        {
          id: l1Calls === 1 ? "wh_bind_1" : "wh_risk_3",
          action: "notify",
          reason: "important",
          bubble: l1Calls === 1 ? "收到 Acme 邮箱绑定确认提醒。" : "警告：检测到异地异常登录！",
        },
      ]);
    };

    const res1 = await engine.ingestWebhookEmail({
      sensorId: "sensor_gmail",
      id: "wh_bind_1",
      from: "Acme <no-reply@acme.example.com>",
      subject: "【Acme】邮箱绑定确认提醒",
      snippet: "您正在绑定邮箱，请留意安全状态。",
    });
    assert.equal(res1.statusCode, 202);
    assert.equal(res1.body.status, "queued");
    await engine.flushPendingWebhookTriage();
    assert.equal(l1Calls, 1);

    // 2nd related email within 10m -> suppressed at L0 (0 Token, no extra L1 call)
    const res2 = await engine.ingestWebhookEmail({
      sensorId: "sensor_gmail",
      id: "wh_bind_2",
      from: "Acme <security@acme.example.com>",
      subject: "【Acme】邮箱绑定成功通知",
      snippet: "您的安全邮箱已成功绑定。",
    });
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.body.status, "deduplicated_window");
    assert.equal(res2.body.reason, "l0_window_dedup");
    assert.equal(l1Calls, 1);

    // 3rd email from SAME sender is an urgent security alert -> MUST bypass window & queue L1
    const res3 = await engine.ingestWebhookEmail({
      sensorId: "sensor_gmail",
      id: "wh_risk_3",
      from: "Acme <security@acme.example.com>",
      subject: "【Acme】异地异常登录安全告警",
      snippet: "检测到非本人操作登录，请立即检查账户安全。",
    });
    assert.equal(res3.statusCode, 202);
    assert.equal(res3.body.status, "queued");
    await engine.flushPendingWebhookTriage();
    assert.equal(l1Calls, 2);

    const sensorAfter = store.get().sensors.find((s) => s.id === "sensor_gmail")!;
    assert.equal(sensorAfter.filteredCount, 1);
    assert.equal(sensorAfter.notifiedCount, 2);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("T-081: evaluateWorkerTurnForStream silences unsolicited routine T-xxx dev/release completions while preserving user requests & urgent incidents", () => {
  const routineDevCompletion =
    "T-077 与 T-078 方案 B Wave 2 架构重构瘦身已完成，单测 161/161 全绿，0 error，无异常，已热重载上线。";

  // 1. No active user request -> silent denoise (even though it mentions 上线 / 热重载)
  const unsolicited = evaluateWorkerTurnForStream({
    text: routineDevCompletion,
    title: "项目负责人",
    labels: { company: "demo-studio", role: "lead" },
    outcomeKind: "completed",
    workerId: "coord_lead_1",
    pendingCoordinatorReport: false,
    hasActiveUserRequest: false,
  });
  assert.deepEqual(unsolicited, {
    shouldSync: false,
    reason: "routine_dev_completion_silent",
  });
  assert.equal(hasUrgentIncidentOrAlertSignal(routineDevCompletion, "项目负责人"), false);

  // 2. Active user-requested follow-up -> synced immediately!
  const userRequested = evaluateWorkerTurnForStream({
    text: routineDevCompletion,
    title: "项目负责人",
    labels: { company: "demo-studio", role: "lead" },
    outcomeKind: "completed",
    workerId: "coord_lead_1",
    pendingCoordinatorReport: true,
    hasActiveUserRequest: true,
  });
  assert.equal(userRequested.shouldSync, true);

  // 3. No active user request, BUT reports genuine production incident/blocker -> synced immediately!
  const incident = evaluateWorkerTurnForStream({
    text: "巡检发现线上故障：Webhook 网关持续报错且服务不可用，热重载失败，需要人工介入排查。",
    title: "项目负责人",
    labels: { company: "demo-studio", role: "lead" },
    outcomeKind: "completed",
    workerId: "coord_lead_1",
    pendingCoordinatorReport: false,
    hasActiveUserRequest: false,
  });
  assert.deepEqual(incident, {
    shouldSync: true,
    reason: "urgent_incident_or_alert",
  });

  // 4. Failed outcome -> always synced!
  const failed = evaluateWorkerTurnForStream({
    text: "执行异常终止",
    title: "后台研发组",
    labels: { company: "demo-studio" },
    outcomeKind: "failed",
    workerId: "coord_lead_1",
    pendingCoordinatorReport: false,
    hasActiveUserRequest: false,
  });
  assert.deepEqual(failed, {
    shouldSync: true,
    reason: "failed_outcome",
  });
});

test("T-081: agent.turn.after silently finalizes unsolicited routine T-xxx coordinator completion with 0 bubbles, 0 unread, and 0 bridge push", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-t081-turn-"));
  const engine = new ProactiveEngine();
  try {
    const store = new BotStateStore(tmpDir);
    const nowIso = new Date().toISOString();
    await store.mutate((draft) => {
      draft.workers.push({
        id: "coord_silent_1",
        agentId: "agt_lead_silent",
        workspaceId: "wks_demo",
        title: "项目负责人",
        cwd: tmpDir,
        provider: "antigravity/gemini-4-neon",
        isolation: "local",
        status: "running",
        goal: "routine maintenance",
        notifyChiefOnFinish: false,
        pendingCoordinatorReport: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });

    const engAny = engine as unknown as {
      store: BotStateStore;
      settings: typeof DEFAULT_BOT_SETTINGS;
      attachLifecycleHooks: (server: PluginServerContext) => void;
    };
    engAny.store = store;
    engAny.settings = {
      ...DEFAULT_BOT_SETTINGS,
      homeCwd: tmpDir,
      memoryFilePath: path.join(tmpDir, "MEMORY.md"),
      desktopNotify: false,
    };

    const hooks = new Map<string, (...args: unknown[]) => Promise<void>>();
    const fakeServer = {
      addHook: (name: string, fn: (...args: unknown[]) => Promise<void>) => {
        hooks.set(name, fn);
        return () => hooks.delete(name);
      },
    } as unknown as PluginServerContext;
    engAny.attachLifecycleHooks(fakeServer);

    const turnAfter = hooks.get("agent.turn.after");
    assert.ok(turnAfter, "agent.turn.after hook must be registered");

    const fakePaseo = {
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  turnId: "turn_routine_1",
                  item: {
                    type: "assistant_message",
                    text: "T-078 代码瘦身与重构已闭环，单测 161/161 全绿，0 error，已热重载上线。",
                  },
                },
              ],
            }),
          },
          refresh: async () => ({
            agent: {
              id: "agt_lead_silent",
              cwd: tmpDir,
              title: "项目负责人",
              labels: { company: "demo-studio", role: "lead" },
            },
          }),
        }),
      },
    } as unknown as PaseoApi;

    await turnAfter(
      {
        agent: {
          id: "agt_lead_silent",
          cwd: tmpDir,
          workspaceId: "wks_demo",
          title: "项目负责人",
          labels: { company: "demo-studio", role: "lead" },
        },
        turnId: "turn_routine_1",
        outcome: { kind: "completed" },
      },
      { paseo: fakePaseo },
    );

    const after = store.get();
    assert.equal(after.messages.length, 0, "Routine unsolicited T-xxx completion must NOT emit proactive bubble");
    assert.equal(after.workers[0].status, "completed");
    assert.ok(after.routingTelemetry.l0Hits >= 1);
    assert.equal(engine.computeBeaconState(after).unreadCount, 0);
  } finally {
    await engine.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
