import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BotConsoleScreen } from "./client/BotConsoleScreen";
import { messages } from "./client/i18n";
import { BotSettingsScreen } from "./client/SettingsScreen";
import { PaseoBotSidebarItem } from "./client/SidebarItem";
import {
  clearBotStore,
  getLiveBotSnapshot,
  optimisticSetGlobalPaused,
  registerBotFullSync,
  requestComposerFocus,
  setLiveBotSnapshot,
  setLiveBotSummary,
  setRequestedDrawerSection,
  type ManagementDrawerSection,
} from "./client/store";
import { mountGlobalBotShortcut } from "./client/web";
import {
  getBotSnapshotRpc,
  SCREEN_ID,
  SETTINGS_SCREEN_ID,
  SIDEBAR_ITEM_ID,
  sendChatMessageRpc,
  setGlobalPauseRpc,
  watchBotStateSubscription,
  watchBotSummarySubscription,
} from "./shared/contracts";

function resolveDrawerArg(rawArg: string): ManagementDrawerSection | "chat" | null {
  const clean = rawArg.trim().toLowerCase();
  if (!clean || clean === "inbox" || clean === "chat") return "chat";
  if (
    clean === "missions" ||
    clean === "rules" ||
    clean === "schedules" ||
    clean === "schedule" ||
    clean === "plans" ||
    clean === "plan"
  ) {
    return "rules";
  }
  if (clean === "memory" || clean === "mem") {
    return "memory";
  }
  return null;
}

export default function contribute(client: PluginClientContext) {
  const lifetime = new AbortController();
  let summaryStartupTimer: ReturnType<typeof setTimeout> | null = null;

  // Lazy full-state sync: only active while BotConsoleScreen is mounted
  registerBotFullSync(() => {
    const ctrl = new AbortController();
    const onLifetimeAbort = () => ctrl.abort();
    lifetime.signal.addEventListener("abort", onLifetimeAbort, { once: true });
    const sub = client.subscribe(
      watchBotStateSubscription,
      {},
      (snapshot) => {
        if (!ctrl.signal.aborted && !lifetime.signal.aborted) {
          setLiveBotSnapshot(snapshot);
        }
      },
      { signal: ctrl.signal },
    );
    void sub.ready.catch(() => {
      if (ctrl.signal.aborted || lifetime.signal.aborted) return;
      void client
        .rpc(getBotSnapshotRpc, {})
        .then((snap) => {
          if (!ctrl.signal.aborted && !lifetime.signal.aborted) {
            setLiveBotSnapshot(snap);
          }
        })
        .catch(() => undefined);
    });
    return () => {
      lifetime.signal.removeEventListener("abort", onLifetimeAbort);
      ctrl.abort();
      sub();
    };
  });

  // Yield first paint, then subscribe to lightweight sidebar badge counts only (~100B vs ~37KB)
  summaryStartupTimer = setTimeout(() => {
    summaryStartupTimer = null;
    if (lifetime.signal.aborted) return;
    const summarySub = client.subscribe(
      watchBotSummarySubscription,
      {},
      (summary) => {
        if (!lifetime.signal.aborted) {
          setLiveBotSummary(summary);
        }
      },
      { signal: lifetime.signal },
    );
    void summarySub.ready.catch(() => undefined);
  }, 1000);

  const openPrimaryBotEntry = (
    openScreenFn: PluginClientContext["openScreen"] = client.openScreen,
  ) => {
    setRequestedDrawerSection(null);
    requestComposerFocus();
    openScreenFn({ screenId: SCREEN_ID });
  };

  const cleanups = [
    mountGlobalBotShortcut(() => {
      openPrimaryBotEntry(client.openScreen);
    }),

    client.addScreen({
      id: SCREEN_ID,
      title: messages.message("pluginTitle"),
      Component: BotConsoleScreen,
    }),

    client.addSidebarHeaderItem({
      id: SIDEBAR_ITEM_ID,
      title: messages.message("sidebarLabel"),
      Component: PaseoBotSidebarItem,
    }),

    client.addSettingsScreen({
      id: SETTINGS_SCREEN_ID,
      title: messages.message("settingsTitle"),
      icon: "Bot",
      Component: BotSettingsScreen,
    }),

    client.addSlashCommand({
      name: "bot",
      context: "workspace",
      description: messages.message("slashBotDesc"),
      argumentHint: messages.message("slashBotHint"),
      async onSubmit({ args, workspace, rpc, openScreen }) {
        const raw = args.trim();
        const target = resolveDrawerArg(raw);
        if (target && target !== "chat") {
          setRequestedDrawerSection(target);
          openScreen({ screenId: SCREEN_ID, params: { drawer: target } });
          return;
        }
        setRequestedDrawerSection(null);
        openPrimaryBotEntry(openScreen);
        if (target === "chat") return;
        await rpc(sendChatMessageRpc, {
          text: raw,
          cwd: workspace.directory,
        });
      },
    }),

    client.addCommandCenterItem({
      id: "paseo-bot-open",
      title: messages.message("cmdOpenConsole"),
      icon: "Bot",
      keywords: [
        "bot",
        "butler",
        "wish",
        "chat",
        "shortcut",
        "cmd+shift+b",
        "ctrl+shift+b",
        "管家",
        "自动规则",
        "后台",
        "定时",
      ],
      context: "global",
      onSelect({ openScreen }) {
        openPrimaryBotEntry(openScreen);
      },
    }),

    client.addCommandCenterItem({
      id: "paseo-bot-schedules",
      title: messages.message("cmdOpenSchedules"),
      icon: "CalendarClock",
      keywords: ["schedule", "schedules", "plan", "cron", "trigger", "rule", "计划", "定时", "自动规则"],
      context: "global",
      onSelect({ openScreen }) {
        setRequestedDrawerSection("rules");
        openScreen({ screenId: SCREEN_ID, params: { drawer: "rules" } });
      },
    }),

    client.addCommandCenterItem({
      id: "paseo-bot-toggle-pause",
      title: messages.message("cmdTogglePause"),
      icon: "Pause",
      keywords: ["pause", "resume", "trigger", "暂停", "触发"],
      context: "global",
      async onSelect({ rpc }) {
        const next = !getLiveBotSnapshot().globalPaused;
        optimisticSetGlobalPaused(next);
        await rpc(setGlobalPauseRpc, { paused: next });
      },
    }),
  ];

  return () => {
    lifetime.abort();
    if (summaryStartupTimer) {
      clearTimeout(summaryStartupTimer);
      summaryStartupTimer = null;
    }
    for (const remove of cleanups) {
      remove();
    }
    clearBotStore();
  };
}
