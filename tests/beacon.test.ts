import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BotSnapshotSchema, BotSummarySchema, type BeaconState } from "../shared/contracts.ts";
import {
  BeaconBroadcastDebouncer,
  computeBeaconSignature,
  MAX_BEACON_SUMMARY_CHARS,
  resolveBeaconState,
} from "../server/beacon.ts";
import { ProactiveEngine } from "../server/engine.ts";
import { BotStateStore } from "../server/storage.ts";

test("resolveBeaconState enforces strict 5-state priority: needs_approval > error > unread > running > idle", () => {
  // 1. All present -> needs_approval wins
  const approvalWin = resolveBeaconState({
    pendingApprovalCount: 2,
    errorCount: 3,
    unreadCount: 5,
    runningCount: 4,
  });
  assert.equal(approvalWin.status, "needs_approval");
  assert.equal(approvalWin.summary, "2 项待确认");
  assert.ok(approvalWin.summary.length <= MAX_BEACON_SUMMARY_CHARS);

  // 2. No approvals -> error wins over unread/running
  const errorWin = resolveBeaconState({
    pendingApprovalCount: 0,
    errorCount: 1,
    unreadCount: 4,
    runningCount: 2,
  });
  assert.equal(errorWin.status, "error");
  assert.equal(errorWin.summary, "1 项任务异常");

  // 3. No approvals/errors -> unread wins over running
  const unreadWin = resolveBeaconState({
    pendingApprovalCount: 0,
    errorCount: 0,
    unreadCount: 3,
    runningCount: 2,
  });
  assert.equal(unreadWin.status, "unread");
  assert.equal(unreadWin.summary, "3 条新消息");

  // 4. Only running -> running
  const runningWin = resolveBeaconState({
    pendingApprovalCount: 0,
    errorCount: 0,
    unreadCount: 0,
    runningCount: 1,
  });
  assert.equal(runningWin.status, "running");
  assert.equal(runningWin.summary, "正在执行 1 项后台任务");

  // 5. All zero -> idle with empty summary
  const idleWin = resolveBeaconState({
    pendingApprovalCount: 0,
    errorCount: 0,
    unreadCount: 0,
    runningCount: 0,
  });
  assert.equal(idleWin.status, "idle");
  assert.equal(idleWin.summary, "");
});

test("BeaconBroadcastDebouncer emits urgent states immediately, coalesces transitional states, and skips duplicate signatures", async () => {
  const emitted: BeaconState[] = [];
  const debouncer = new BeaconBroadcastDebouncer({
    windowMs: 60,
    onEmit: (b) => emitted.push(b),
  });

  // 1. Urgent needs_approval emits immediately (0ms)
  const urgent = resolveBeaconState({
    pendingApprovalCount: 1,
    errorCount: 0,
    unreadCount: 0,
    runningCount: 0,
    updatedAt: "2026-11-29T10:00:00.000Z",
  });
  const r1 = debouncer.schedule(urgent);
  assert.equal(r1.emittedImmediately, true);
  assert.equal(emitted.length, 1);

  // 2. Identical signature with different updatedAt is skipped (no redundant redraw)
  const urgentDup = resolveBeaconState({
    pendingApprovalCount: 1,
    errorCount: 0,
    unreadCount: 0,
    runningCount: 0,
    updatedAt: "2026-11-29T10:00:05.000Z",
  });
  assert.equal(computeBeaconSignature(urgent), computeBeaconSignature(urgentDup));
  const r2 = debouncer.schedule(urgentDup);
  assert.equal(r2.skipped, true);
  assert.equal(emitted.length, 1);

  // 3. Rapid transitional updates (running 1 -> running 2 -> unread 1) coalesce into a single emission
  debouncer.schedule(
    resolveBeaconState({ pendingApprovalCount: 0, errorCount: 0, unreadCount: 0, runningCount: 1 }),
  );
  debouncer.schedule(
    resolveBeaconState({ pendingApprovalCount: 0, errorCount: 0, unreadCount: 0, runningCount: 2 }),
  );
  debouncer.schedule(
    resolveBeaconState({ pendingApprovalCount: 0, errorCount: 0, unreadCount: 1, runningCount: 0 }),
  );
  assert.equal(emitted.length, 1); // Not emitted synchronously

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].status, "unread");
  assert.equal(emitted[1].unreadCount, 1);

  // 4. Urgent error cancels pending transitional timer and emits immediately
  debouncer.schedule(
    resolveBeaconState({ pendingApprovalCount: 0, errorCount: 0, unreadCount: 0, runningCount: 1 }),
  );
  const errState = resolveBeaconState({
    pendingApprovalCount: 0,
    errorCount: 1,
    unreadCount: 0,
    runningCount: 0,
  });
  const rErr = debouncer.schedule(errState);
  assert.equal(rErr.emittedImmediately, true);
  assert.equal(emitted.length, 3);
  assert.equal(emitted[2].status, "error");

  debouncer.stop();
});

test("ProactiveEngine exposes beacon in getSnapshot & getSummary with zero state.json breakage", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-bot-beacon-"));
  const store = new BotStateStore(dir);
  const engine = new ProactiveEngine({ store });

  const idleSnap = BotSnapshotSchema.parse(await engine.getSnapshot({ includeMemory: false }));
  const idleSummary = BotSummarySchema.parse(await engine.getSummary());
  assert.equal(idleSnap.beacon?.status, "idle");
  assert.equal(idleSnap.beacon?.summary, "");
  assert.equal(idleSummary.beacon?.status, "idle");

  // Add a running worker -> running beacon
  await store.mutate((draft) => {
    draft.workers.push({
      id: "wrk_b1",
      agentId: "agt_b1",
      title: "后台核查",
      cwd: dir,
      provider: "antigravity/gemini-4-carbon",
      isolation: "local",
      status: "running",
      goal: "check",
      notifyChiefOnFinish: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });
  const runningSummary = await engine.getSummary();
  assert.equal(runningSummary.beacon?.status, "running");
  assert.equal(runningSummary.beacon?.runningCount, 1);

  // Add a pending approval -> needs_approval overrides running immediately
  const receivedSummaries: Array<{ status?: string }> = [];
  engine.subscribeSummary((s) => receivedSummaries.push({ status: s.beacon?.status }));
  await engine.createApproval({
    title: "敏感操作审批",
    actionSummary: "需要老板确认",
    riskLevel: "high",
    followUpPrompt: "proceed",
    cwd: dir,
  });
  assert.ok(receivedSummaries.some((s) => s.status === "needs_approval"));

  await engine.stop();
});
