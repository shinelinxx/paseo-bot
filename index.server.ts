import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  curateFeedRpc,
  deleteMemoryFactRpc,
  deleteTriggerRpc,
  dismissSuggestionRpc,
  draftMissionRpc,
  ensureChiefBotRpc,
  executeFeedActionRpc,
  getBotSnapshotRpc,
  inboundChannelMessageRpc,
  installPresetRpc,
  listChatMessagesRpc,
  listMemoryFactsRpc,
  listModelsRpc,
  manageNativeScheduleRpc,
  manageWorkerRpc,
  markFeedReadRpc,
  markMessagesReadRpc,
  probeEventSensorsRpc,
  resolveApprovalRpc,
  runTriggerNowRpc,
  saveMemoryRpc,
  sendChatMessageRpc,
  setGlobalPauseRpc,
  submitWishRpc,
  testChannelBridgeRpc,
  tidySessionsRpc,
  toggleTriggerRpc,
  updateButlerProfileRpc,
  updateEventSensorRpc,
  upsertNativeScheduleRpc,
  upsertTriggerRpc,
  watchBotStateSubscription,
  watchBotSummarySubscription,
} from "./shared/contracts.ts";
import { paseoBotSettings } from "./shared/settings.ts";
import { ProactiveEngine } from "./server/engine.ts";
import { registerBotAgentTools } from "./server/tools.ts";

const IPC_ERROR_GUARD = Symbol.for("paseo.plugin.ipcChannelClosedGuard");
if (!(process as unknown as Record<symbol, boolean>)[IPC_ERROR_GUARD]) {
  (process as unknown as Record<symbol, boolean>)[IPC_ERROR_GUARD] = true;
  process.on("error", (err: Error & { code?: string }) => {
    if (err?.code === "ERR_IPC_CHANNEL_CLOSED" || err?.code === "EPIPE") return;
    throw err;
  });
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(paseoBotSettings);
  const engine = new ProactiveEngine();
  const ready = engine.start(server, settingsHandle);
  const removeToolsHook = registerBotAgentTools(server, engine);
  let prewarmScheduled = false;
  const attachAndPrewarm = (paseo: Parameters<ProactiveEngine["attachPaseo"]>[0]) => {
    engine.attachPaseo(paseo);
    if (!prewarmScheduled) {
      prewarmScheduled = true;
      void ready.then(() => engine.scheduleL1Prewarm(2_500)).catch(() => undefined);
    }
  };

  server.handle(getBotSnapshotRpc, async (_input, { paseo }) => {
    attachAndPrewarm(paseo);
    await ready;
    return engine.getSnapshot();
  });

  server.handle(watchBotSummarySubscription, (_input, { paseo, push, signal }) => {
    if (signal.aborted) return;
    attachAndPrewarm(paseo);
    void ready
      .then(async () => {
        if (signal.aborted) return;
        await push(await engine.getSummary());
      })
      .catch(() => undefined);

    const unsub = engine.subscribeSummary((summary) => {
      if (signal.aborted) return;
      void push(summary).catch(() => undefined);
    });
    signal.addEventListener("abort", () => unsub(), { once: true });
  });

  server.handle(watchBotStateSubscription, (_input, { paseo, push, signal }) => {
    if (signal.aborted) return;
    attachAndPrewarm(paseo);
    void ready
      .then(async () => {
        if (signal.aborted) return;
        await push(await engine.getSnapshot());
      })
      .catch(() => undefined);

    const unsub = engine.subscribeSnapshots((snapshot) => {
      if (signal.aborted) return;
      void push(snapshot).catch(() => undefined);
    });
    signal.addEventListener("abort", () => unsub(), { once: true });
  });

  server.handle(listModelsRpc, async ({ refresh }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.listAvailableModels(Boolean(refresh));
  });

  server.handle(ensureChiefBotRpc, async ({ reset, provider }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.ensureChiefBot({ reset, provider });
  });

  server.handle(submitWishRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.submitWish(input);
  });

  server.handle(sendChatMessageRpc, async (input, { paseo }) => {
    attachAndPrewarm(paseo);
    await ready;
    const res = await engine.sendChatMessage(input);
    if (!engine.store.get().l1AgentId) {
      engine.scheduleL1Prewarm(3_000);
    }
    return res;
  });

  server.handle(markMessagesReadRpc, async ({ upToMessageId }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.markMessagesRead(upToMessageId);
  });

  server.handle(listChatMessagesRpc, async ({ beforeId, limit }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.listChatMessages({ beforeId, limit });
  });

  server.handle(updateButlerProfileRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.updateButlerProfile(input);
  });

  server.handle(draftMissionRpc, async ({ intent, cwd }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return { draft: await engine.draftMission(intent, cwd) };
  });

  server.handle(upsertTriggerRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.upsertTrigger(input);
  });

  server.handle(toggleTriggerRpc, async ({ id, enabled }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    const ok = await engine.toggleTrigger(id, enabled);
    return { ok };
  });

  server.handle(deleteTriggerRpc, async ({ id, clearFinishedReminders }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    if (clearFinishedReminders) {
      const removedCount = await engine.clearFinishedReminders();
      return { ok: true, removedCount };
    }
    if (!id) return { ok: false, removedCount: 0 };
    const ok = await engine.deleteTrigger(id);
    return { ok, removedCount: ok ? 1 : 0 };
  });

  server.handle(runTriggerNowRpc, async ({ id }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.dispatchTrigger(id, {
      reason: "manual_ui_run",
      detail: "Triggered manually from Paseo Bot console.",
      manual: true,
    });
  });

  server.handle(installPresetRpc, async ({ presetId }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.installPreset(presetId);
  });

  server.handle(resolveApprovalRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.resolveApproval(input);
  });

  server.handle(curateFeedRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.curateFeed(input);
  });

  server.handle(executeFeedActionRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.executeFeedAction(input);
  });

  server.handle(dismissSuggestionRpc, async ({ suggestionId }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.dismissSuggestion(suggestionId);
  });

  server.handle(manageWorkerRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.manageWorker(input);
  });

  server.handle(upsertNativeScheduleRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.upsertNativeSchedule(input);
  });

  server.handle(manageNativeScheduleRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.manageNativeSchedule(input);
  });

  server.handle(
    markFeedReadRpc,
    async ({ id, clearSilent, dismissId, clearRead }, { paseo }) => {
      engine.attachPaseo(paseo);
      await ready;
      let removedCount = 0;
      await engine.store.mutate((draft) => {
        if (dismissId) {
          const before = draft.feed.length;
          draft.feed = draft.feed.filter((f) => f.id !== dismissId);
          removedCount += before - draft.feed.length;
          return;
        }
        if (clearSilent) {
          const before = draft.feed.length;
          draft.feed = draft.feed.filter((f) => f.level !== "silent");
          removedCount += before - draft.feed.length;
        }
        if (clearRead) {
          const before = draft.feed.length;
          draft.feed = draft.feed.filter(
            (f) => f.unread || f.inProgress || f.level === "approval_required",
          );
          removedCount += before - draft.feed.length;
          return;
        }
        for (const f of draft.feed) {
          if (!id || f.id === id) {
            f.unread = false;
          }
        }
        if (!id) {
          for (const m of draft.messages) {
            m.unread = false;
          }
        }
      });
      await engine.broadcastSnapshot();
      return { ok: true, removedCount };
    },
  );

  server.handle(saveMemoryRpc, async ({ content }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    const path = engine.getSettings().memoryFilePath;
    await engine.store.writeMemory(path, content);
    await engine.syncProfilePreferencesFromMemoryText(content);
    await engine.broadcastSnapshot();
    return { ok: true, path };
  });

  server.handle(listMemoryFactsRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.listMemoryFacts(input);
  });

  server.handle(deleteMemoryFactRpc, async ({ id }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.deleteMemoryFact(id);
  });

  server.handle(setGlobalPauseRpc, async ({ paused }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    const next = await engine.setGlobalPaused(paused);
    return { paused: next };
  });

  server.handle(tidySessionsRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.tidySessions(input);
  });

  server.handle(updateEventSensorRpc, async (input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.updateEventSensor(input);
  });

  server.handle(probeEventSensorsRpc, async ({ id }, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    const sensors = await engine.probeEventSensors(id);
    return { sensors };
  });

  server.handle(inboundChannelMessageRpc, async (input, { paseo }) => {
    attachAndPrewarm(paseo);
    await ready;
    return engine.handleInboundChannelMessage(input);
  });

  server.handle(testChannelBridgeRpc, async (_input, { paseo }) => {
    engine.attachPaseo(paseo);
    await ready;
    return engine.testChannelBridge();
  });

  return async () => {
    removeToolsHook();
    await engine.stop();
  };
}
