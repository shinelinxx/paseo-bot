import os from "node:os";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  ApprovalRiskSchema,
  GovernanceLevelSchema,
  TriggerKindSchema,
  type FeedAction,
} from "../shared/contracts.ts";
import { createShortId } from "./storage.ts";
import type { ProactiveEngine } from "./engine.ts";
import { readNativeScheduleFromDisk } from "./schedules.ts";
import { readWebpage } from "./webpage-reader.ts";

const BOT_HEALTH_SCHEDULE_NAME = "Paseo Bot 自身健康巡检与自愈修复";

const ToolActionInputSchema = z.object({
  label: z.string().min(1).describe("Short button label, e.g. '一键归档' or '2小时后再提醒'"),
  kind: z
    .enum(["delegate", "wish", "self_wake"])
    .describe("delegate = background worker, wish = continue in session, self_wake = scheduled check"),
  prompt: z.string().min(1).describe("Actionable instructions executed when the user taps this button"),
  cwd: z.string().optional().describe("Optional target workspace directory"),
  targetAgentId: z
    .string()
    .optional()
    .describe("Optional specific session/agent ID (or prefix) to route this follow-up action directly into"),
  delayMinutes: z
    .number()
    .min(1)
    .max(60 * 24 * 14)
    .optional()
    .describe("Delay in minutes when kind='self_wake'"),
});

export function hasAiCompanyLabels(labels: Record<string, string | undefined>): boolean {
  if (labels["paseo-bot/role"]) return false;
  return Boolean(
    labels.company ||
      labels.dept ||
      labels.role === "lead" ||
      labels.role === "coordinator" ||
      labels["company.role"] ||
      labels["agent-company/role"] ||
      labels["paseo-company/role"] ||
      labels["paseo-company/dept"] ||
      labels["paseo-company/name"],
  );
}

/**
 * T-051: Identify AI Company Lead / Coordinator sessions (by company labels + lead role/dept/title)
 * so they always receive `paseo_bot_list_projects` + `paseo_bot_handoff_to_project_lead` for zero-confirmation misroute rerouting.
 */
export function isCompanyLeadSessionRequest(
  labels: Record<string, string | undefined>,
  title?: string,
): boolean {
  if (!hasAiCompanyLabels(labels)) return false;
  const roleVals = [
    labels.role,
    labels["company.role"],
    labels["agent-company/role"],
    labels["paseo-company/role"],
  ]
    .map((v) => (v ?? "").trim().toLowerCase())
    .filter(Boolean);
  if (roleVals.some((v) => v === "lead" || v === "coordinator")) {
    return true;
  }
  if (
    labels.isLead?.toLowerCase() === "true" ||
    labels["is_lead"]?.toLowerCase() === "true"
  ) {
    return true;
  }
  const deptVals = [labels.dept, labels["paseo-company/dept"]]
    .map((v) => (v ?? "").trim().toLowerCase())
    .filter(Boolean);
  if (deptVals.some((v) => v.includes("lead") || v.includes("coordinator"))) {
    return true;
  }
  if (title && /(?:项目负责人|大老板|总控|总舵|\blead\b|\bcoordinator\b)/iu.test(title)) {
    return true;
  }
  return false;
}

export function registerBotAgentTools(
  server: PluginServerContext,
  engine: ProactiveEngine,
): () => void {
  const createTriggerTool = defineAgentTool({
    name: "paseo_bot_create_trigger",
    description:
      "Create or update a persistent Paseo Bot rule or unified Paseo schedule (file_watch, webhook, poll_command, or schedule — schedules are automatically unified with Paseo Sidebar Schedules).",
    input: z.object({
      id: z.string().optional().describe("Existing trigger or schedule ID when updating"),
      name: z.string().min(1).describe("Mission or schedule name"),
      kind: TriggerKindSchema.describe("file_watch | webhook | poll_command | schedule | self_wake"),
      governance: GovernanceLevelSchema.optional().describe("autonomous | notify | require_approval"),
      cwd: z.string().optional().describe("Workspace directory"),
      prompt: z.string().min(1).describe("Instructions when triggered"),
      watchPath: z.string().optional().describe("Target path for file_watch"),
      pollCommand: z.string().optional().describe("Shell command or URL for poll_command"),
      pollIntervalSec: z.number().int().min(10).max(604800).optional().describe("Seconds interval"),
      dailyTime: z.string().optional().describe("Daily local HH:mm for schedule, e.g. 09:00"),
      cron: z
        .string()
        .optional()
        .describe("Optional 5-field cron expression for kind='schedule', e.g. '30 9,21 * * *'"),
      timezone: z
        .string()
        .optional()
        .describe("Optional IANA timezone for kind='schedule', defaults to local timezone"),
      matchRegex: z.string().optional().describe("Optional regex filter"),
    }),
    async execute(input, { agent, paseo }) {
      engine.attachPaseo(paseo);
      const resolvedCwd = input.cwd || agent.cwd || engine.getSettings().homeCwd;

      if (input.kind === "schedule") {
        const isLegacyTriggerId = Boolean(input.id?.startsWith("trg_"));
        const sched = await engine.upsertNativeSchedule({
          id: input.id && !isLegacyTriggerId ? input.id : undefined,
          name: input.name,
          prompt: input.prompt,
          cwd: resolvedCwd,
          dailyTime: input.dailyTime,
          cron: input.cron,
          timezone: input.timezone,
          everySec: input.pollIntervalSec,
          governance: input.governance ?? "notify",
        });
        if (isLegacyTriggerId && input.id) {
          await engine.deleteTrigger(input.id);
        }
        return {
          text: `Saved unified Paseo schedule '${sched.name}' (id: ${sched.id}, cadence: ${sched.cadence}, status: ${sched.status}). Synced across both Paseo Sidebar Schedules and Paseo Bot.`,
          structuredContent: { schedule: sched },
        };
      }

      const saved = await engine.upsertTrigger({
        ...input,
        cwd: resolvedCwd,
      });
      const webhookBaseUrl = engine.getWebhookBaseUrl();
      const webhookUrl =
        saved.kind === "webhook" && saved.webhookKey && webhookBaseUrl
          ? `${webhookBaseUrl}/hook/${saved.webhookKey}`
          : undefined;
      return {
        text: [
          `Saved proactive trigger '${saved.name}' (id: ${saved.id}, kind: ${saved.kind}, enabled: ${saved.enabled}).`,
          webhookUrl ? `Webhook endpoint: POST ${webhookUrl}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        structuredContent: { trigger: saved, webhookUrl },
      };
    },
  });

  const listTriggersTool = defineAgentTool({
    name: "paseo_bot_list_triggers",
    description:
      "List all unified Paseo schedules, Paseo Bot event/diff triggers, delegated workers, pending Sentinel approvals, and wake budget status.",
    input: z.object({}),
    async execute(_input, { paseo }) {
      engine.attachPaseo(paseo);
      const snap = await engine.getSnapshot({ includeMemory: false });
      return {
        text: JSON.stringify(
          {
            globalPaused: snap.globalPaused,
            hourlyWakes: `${snap.hourlyWakesUsed}/${snap.hourlyWakeLimit}`,
            webhookBaseUrl: snap.webhookBaseUrl,
            schedules: snap.nativeSchedules.map((s) => ({
              id: s.id,
              name: s.name,
              cadence: s.cadence,
              cwd: s.cwd,
              provider: s.provider,
              status: s.status,
              nextRunAt: s.nextRunAt,
              lastRunAt: s.lastRunAt,
              lastRunStatus: s.lastRunStatus,
              runCount: s.runCount,
            })),
            triggers: snap.triggers.map((t) => ({
              id: t.id,
              name: t.name,
              kind: t.kind,
              enabled: t.enabled,
              governance: t.governance,
              runCount: t.runCount,
              silentCount: t.silentCount,
              notifyCount: t.notifyCount,
              approvedCount: t.approvedCount,
              noiseRules: t.noiseRules,
              lastOutcome: t.lastOutcome,
              lastTriggeredAt: t.lastTriggeredAt,
              webhookKey: t.webhookKey,
            })),
            sensors: snap.sensors.map((s) => ({
              id: s.id,
              kind: s.kind,
              name: s.name,
              enabled: s.enabled,
              availability: s.availability,
              availabilityNote: s.availabilityNote,
              muteRules: s.muteRules,
              checkedCount: s.checkedCount,
              filteredCount: s.filteredCount,
              notifiedCount: s.notifiedCount,
              lastCheckedAt: s.lastCheckedAt,
            })),
            runningWorkers: snap.workers.filter((w) => w.status === "running"),
            pendingApprovals: snap.approvals.filter((a) => a.status === "pending"),
          },
          null,
          2,
        ),
      };
    },
  });

  const updateTriggerTool = defineAgentTool({
    name: "paseo_bot_update_trigger",
    description: "Enable, pause, or run a unified Paseo schedule or Paseo Bot trigger immediately by ID.",
    input: z.object({
      id: z.string().describe("Schedule ID or Trigger ID"),
      enabled: z.boolean().optional().describe("Set true to enable/resume, false to pause"),
      runNow: z.boolean().optional().describe("Set true to trigger an immediate evaluation run"),
    }),
    async execute({ id, enabled, runNow }, { paseo }) {
      engine.attachPaseo(paseo);
      const snap = await engine.getSnapshot({ includeMemory: false });
      const isNative = snap.nativeSchedules.some((s) => s.id === id);
      if (isNative) {
        const messages: string[] = [];
        if (enabled !== undefined) {
          const res = await engine.manageNativeSchedule({
            id,
            action: enabled ? "resume" : "pause",
          });
          if (!res.ok) return { isError: true, text: res.message };
          messages.push(res.message);
        }
        if (runNow) {
          const res = await engine.manageNativeSchedule({ id, action: "run_once" });
          if (!res.ok) return { isError: true, text: res.message };
          messages.push(res.message);
        }
        return { text: messages.join(" · ") || `Updated schedule ${id}.` };
      }

      if (enabled !== undefined) {
        const ok = await engine.toggleTrigger(id, enabled);
        if (!ok) return { isError: true, text: `Trigger or schedule ${id} not found.` };
      }
      if (runNow) {
        const res = await engine.dispatchTrigger(id, {
          reason: "agent_manual_run",
          detail: "Triggered manually from conversation.",
          manual: true,
        });
        return { text: res.message, isError: !res.ok };
      }
      return { text: `Updated trigger ${id} (enabled=${enabled}).` };
    },
  });

  const deleteTriggerTool = defineAgentTool({
    name: "paseo_bot_delete_trigger",
    description: "Permanently delete a unified Paseo schedule or Paseo Bot trigger by ID.",
    input: z.object({
      id: z.string().describe("Schedule ID or Trigger ID to remove"),
    }),
    async execute({ id }, { paseo }) {
      engine.attachPaseo(paseo);
      const ok = await engine.deleteTrigger(id);
      if (ok) return { text: `Deleted trigger ${id}.` };

      const snap = await engine.getSnapshot({ includeMemory: false });
      if (snap.nativeSchedules.some((s) => s.id === id)) {
        const res = await engine.manageNativeSchedule({ id, action: "delete" });
        return { text: res.ok ? `Deleted schedule ${id}.` : res.message, isError: !res.ok };
      }
      return { isError: true, text: `Trigger or schedule ${id} not found.` };
    },
  });

  const selfWakeTool = defineAgentTool({
    name: "paseo_bot_self_wake",
    description:
      "Schedule a self-wake check in N minutes to follow up on an ongoing multi-step goal (e.g. waiting for a reply, build, or status change). Automatically disables after firing once.",
    input: z.object({
      delayMinutes: z.number().min(1).max(60 * 24 * 14).describe("Minutes from now to wake up"),
      name: z.string().min(1).describe("Short label for this follow-up check"),
      followUpPrompt: z
        .string()
        .min(1)
        .describe("Context and instructions for your future self when waking up"),
      cwd: z.string().optional().describe("Workspace directory to wake up in"),
      governance: GovernanceLevelSchema.optional(),
    }),
    async execute({ delayMinutes, name, followUpPrompt, cwd, governance }, { agent, paseo }) {
      engine.attachPaseo(paseo);
      const onceAt = new Date(Date.now() + Math.round(delayMinutes * 60_000)).toISOString();
      const created = await engine.upsertTrigger({
        name: `Self-Wake · ${name}`,
        description: `Scheduled self-wake at ${onceAt}`,
        kind: "self_wake",
        governance: governance ?? "notify",
        executionTarget: "scout_helper",
        cwd: cwd || agent.cwd || engine.getSettings().homeCwd,
        prompt: followUpPrompt,
        onceAt,
        maxRuns: 1,
        cooldownSec: 0,
      });
      return {
        text: `Scheduled self-wake '${created.name}' (id: ${created.id}) for ${onceAt}.`,
        structuredContent: { triggerId: created.id, onceAt },
      };
    },
  });

  const delegateTaskTool = defineAgentTool({
    name: "paseo_bot_delegate_task",
    description:
      "Delegate a coding, research, or operational task asynchronously to a target workspace. If the target workspace has a resident AI Company Coordinator ('总控'), Paseo Bot automatically hands the task to that coordinator unless preferCoordinator=false or isolation='worktree'.",
    input: z.object({
      title: z.string().min(1).describe("Short title for the delegated task"),
      cwd: z.string().min(1).describe("Absolute path of the target project/workspace directory"),
      prompt: z.string().min(1).describe("Complete actionable brief for the worker or company coordinator"),
      provider: z
        .string()
        .optional()
        .describe("Optional provider/model override when spawning a standalone worker"),
      isolation: z
        .enum(["local", "worktree"])
        .optional()
        .describe("Use 'worktree' for isolated git branch work, or 'local' (default)"),
      targetAgentId: z
        .string()
        .optional()
        .describe("Optional explicit agent/session ID (or prefix) to deliver this task directly into"),
      preferCoordinator: z
        .boolean()
        .optional()
        .describe("Defaults to true: route to the target project's resident Company Coordinator ('总控') when available"),
      notifyChiefOnFinish: z.boolean().optional(),
    }),
    async execute(input, { agent, paseo }) {
      engine.attachPaseo(paseo);
      const rawLabels = (agent as unknown as { labels?: unknown }).labels;
      const callerLabels =
        rawLabels && typeof rawLabels === "object" && !Array.isArray(rawLabels)
          ? (rawLabels as Record<string, string>)
          : undefined;
      const worker = await engine.delegateTask({
        ...input,
        callerAgentId: agent.id,
        callerLabels,
      });
      const routedHint = worker.pendingCoordinatorReport
        ? `resident company coordinator '${worker.title}' (${worker.agentId}, model: ${worker.provider})`
        : `worker agent ${worker.agentId} (${worker.isolation}, model: ${worker.provider})`;
      return {
        text: `Delegated '${input.title}' to ${routedHint} in ${worker.cwd}. Paseo Bot will automatically report when it finishes or needs permission.`,
        structuredContent: worker,
      };
    },
  });

  const reportOutcomeTool = defineAgentTool({
    name: "paseo_bot_report_outcome",
    description:
      "Report the outcome of a proactive evaluation. Use level='silent' when nothing requires user attention (zero noise), or level='notify' to push an actionable card (with optional Layer-2 details and 1-tap Poke micro-actions) to Paseo Bot.",
    input: z.object({
      level: z.enum(["silent", "notify"]),
      title: z.string().optional().describe("Short headline (required when level='notify')"),
      summary: z
        .string()
        .min(1)
        .describe("Concise conclusion-first markdown summary (keep brief; put deep logs in details)"),
      details: z
        .string()
        .optional()
        .describe("Optional Layer-2 reasoning, evidence, or step breakdown (collapsed by default in UI)"),
      actions: z
        .array(ToolActionInputSchema)
        .max(3)
        .optional()
        .describe("Optional 1-3 one-tap follow-up buttons rendered directly on the card"),
    }),
    async execute({ level, title, summary, details, actions }, { agent, paseo }) {
      engine.attachPaseo(paseo);
      const normalizedActions: FeedAction[] = (actions ?? []).map((act) => ({
        id: createShortId("act"),
        label: act.label,
        kind: act.kind,
        prompt: act.prompt,
        cwd: act.cwd || agent.cwd || undefined,
        targetAgentId: act.targetAgentId?.trim() || undefined,
        delayMinutes: act.delayMinutes,
      }));

      if (agent.background && engine.isManagedScoutAgent(agent.id)) {
        engine.recordScoutOutcome(agent.id, {
          level,
          title,
          summary,
          details,
          actions: normalizedActions,
        });
        return {
          text:
            level === "silent"
              ? "Recorded silent exit. You may finish your turn now."
              : "Recorded proactive briefing card for Paseo Bot Inbox.",
        };
      }

      engine.markTurnReported(agent.id);
      await engine.upsertAgentFeedCard({
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? undefined,
        level,
        title: title || agent.title || "Paseo Bot 动态",
        summary,
        details,
        actions: normalizedActions,
        notifyDesktop: level === "notify",
        appendChiefTimeline: level === "notify",
      });
      return {
        text:
          level === "silent"
            ? "Recorded silent outcome (zero noise; nothing pushed to user stream)."
            : `Published ${level} outcome to Paseo Bot and connected external channels.`,
      };
    },
  });

  const requestApprovalTool = defineAgentTool({
    name: "paseo_bot_request_approval",
    description:
      "Sentinel safety gate: pause before executing a sensitive, external, financial, or irreversible action and place an interactive staging approval card (with draft/command/diff preview) in Paseo Bot.",
    input: z.object({
      title: z.string().min(1).describe("Short title of the action needing approval"),
      actionSummary: z
        .string()
        .min(1)
        .describe("Clear explanation of what will happen, target recipients/files, and why"),
      payloadPreview: z
        .string()
        .optional()
        .describe("Exact staged draft (email To/Subject/Body, shell command, or diff) for user inspection"),
      payloadLanguage: z
        .string()
        .optional()
        .describe("Optional preview format hint, e.g. markdown, bash, json, diff"),
      riskLevel: ApprovalRiskSchema.optional().describe("low, medium, or high"),
      followUpPrompt: z
        .string()
        .min(1)
        .describe("Exact self-contained instructions to execute once the user clicks Approve"),
      cwd: z.string().optional().describe("Workspace directory where approved execution should run"),
    }),
    async execute(
      { title, actionSummary, payloadPreview, payloadLanguage, riskLevel, followUpPrompt, cwd },
      { agent, paseo },
    ) {
      engine.attachPaseo(paseo);
      // T-090 (ISS-014): Mark this turn reported immediately so agent.turn.after
      // never fires a duplicate implicit Magic Link decision card for the same turn.
      engine.markTurnReported(agent.id);
      const scoutMeta = engine.getScoutTriggerMeta(agent.id);
      const item = await engine.createApproval({
        title,
        actionSummary,
        payloadPreview,
        payloadLanguage,
        riskLevel: riskLevel ?? "medium",
        followUpPrompt,
        cwd: cwd || agent.cwd || os.homedir(),
        sourceAgentId: agent.id,
        triggerId: scoutMeta?.triggerId,
        triggerName: scoutMeta?.triggerName,
      });
      return {
        text: `Queued Sentinel approval '${item.title}' (id: ${item.id}). Stop here and wait for the user's decision.`,
        structuredContent: item,
      };
    },
  });

  const memoryReadTool = defineAgentTool({
    name: "paseo_bot_memory_read",
    description:
      "Read Paseo Bot's persistent Markdown memory (MEMORY.md) containing user preferences, goals, and workspace map.",
    input: z.object({}),
    async execute(_input, { paseo }) {
      engine.attachPaseo(paseo);
      const path = engine.getSettings().memoryFilePath;
      const content = await engine.store.readMemory(path);
      return {
        text: content || `(Memory file at ${path} is currently empty)`,
        structuredContent: { path, length: content.length },
      };
    },
  });

  const memoryWriteTool = defineAgentTool({
    name: "paseo_bot_memory_write",
    description:
      "Update Paseo Bot's persistent Markdown memory (MEMORY.md). Supports either appending a note to a section or replacing the full document while preserving YAML frontmatter.",
    input: z.object({
      mode: z.enum(["append_goal", "replace_all"]).default("append_goal"),
      content: z
        .string()
        .min(1)
        .describe("Bullet note to append, or full Markdown when mode='replace_all'"),
    }),
    async execute({ mode, content }, { paseo }) {
      engine.attachPaseo(paseo);
      const memPath = engine.getSettings().memoryFilePath;
      if (mode === "replace_all") {
        await engine.store.writeMemory(memPath, content);
      } else {
        await engine.store.appendMemoryNote(memPath, content);
      }
      const profileSync = await engine.syncProfilePreferencesFromMemoryText(content);
      await engine.broadcastSnapshot();
      return {
        text: `Updated Paseo Bot persistent memory at ${memPath}.`,
        structuredContent: {
          path: memPath,
          ...(profileSync.changed
            ? {
                butlerName: profileSync.butlerName,
                userName: profileSync.userName,
              }
            : {}),
        },
      };
    },
  });

  const escalateTaskTool = defineAgentTool({
    name: "paseo_bot_escalate_task",
    description:
      "Hand off from the L1 fast concierge to L2 (tool/MCP verification, workspace code/files, or Sentinel-guarded execution) or L3 (deep architecture/planning). Emits ackBubble immediately as Beat 1 and runs handoffBrief in the target tier for Beat 2.",
    input: z.object({
      targetTier: z
        .enum(["L2", "L3"])
        .describe("L2 for tool/MCP verification & workspace execution; L3 for deep architecture/analysis"),
      ackBubble: z
        .string()
        .min(1)
        .describe("Warm, natural 1-2 sentence butler transition bubble shown immediately to the user"),
      handoffBrief: z
        .string()
        .min(1)
        .describe("Complete actionable brief with user goal, known context, and safety constraints"),
      cwd: z.string().optional().describe("Optional target workspace directory"),
    }),
    async execute({ targetTier, ackBubble, handoffBrief, cwd }, { agent, paseo }) {
      engine.attachPaseo(paseo);
      engine.recordL1Escalation(agent.id, {
        targetTier,
        ackBubble: ackBubble.trim(),
        handoffBrief: handoffBrief.trim(),
        cwd: cwd?.trim() || undefined,
      });
      return {
        text: `Queued two-beat handoff to ${targetTier}. Stop here and finish your turn without repeating text.`,
        structuredContent: {
          escalated: true,
          targetTier,
        },
      };
    },
  });

  const updateSensorTool = defineAgentTool({
    name: "paseo_bot_update_sensor",
    description:
      "Update a built-in Paseo Bot event sensor (e.g. sensor_gmail, sensor_qq_email): toggle enabled state, adjust pollIntervalSec, or add/remove muteRules when the user asks to stop receiving alerts from a sender, domain, or keyword.",
    input: z.object({
      id: z
        .string()
        .min(1)
        .describe("Sensor ID (e.g. 'sensor_gmail' or 'sensor_qq_email')"),
      enabled: z.boolean().optional().describe("Optional toggle to enable/disable this sensor"),
      pollIntervalSec: z
        .number()
        .int()
        .min(60)
        .max(86_400)
        .optional()
        .describe("Optional polling interval in seconds (60-86400)"),
      addMuteRule: z
        .string()
        .optional()
        .describe("Sender address, domain, or keyword to silently filter at L0"),
      removeMuteRule: z
        .string()
        .optional()
        .describe("Existing mute rule to remove"),
      muteRules: z
        .array(z.string())
        .optional()
        .describe("Optional full replacement list of mute rules"),
    }),
    async execute(input, { paseo }) {
      engine.attachPaseo(paseo);
      try {
        const updated = await engine.updateEventSensor(input);
        return {
          text: `Updated event sensor '${updated.name}' (${updated.id}): enabled=${updated.enabled}, muteRules=${updated.muteRules.length}.`,
          structuredContent: { sensor: updated },
        };
      } catch (err) {
        return {
          isError: true,
          text: err instanceof Error ? err.message : String(err),
        };
      }
    },
  });

  // Strict minimal-privilege whitelist for L1 fast concierge (no delegate_task or destructive tools)
  const butlerL1Tools = [
    memoryReadTool,
    memoryWriteTool,
    listTriggersTool,
    updateTriggerTool,
    updateSensorTool,
    selfWakeTool,
    escalateTaskTool,
  ];

  const scoutTools = [
    reportOutcomeTool,
    requestApprovalTool,
    selfWakeTool,
    memoryReadTool,
    memoryWriteTool,
  ];

  const listProjectsTool = defineAgentTool({
    name: "paseo_bot_list_projects",
    description:
      "Read-only discovery of all active projects and AI Companies known to Paseo Bot (scans active workspaces and `.company/agent-card.json` metadata). Call this before `paseo_bot_handoff_to_project_lead` whenever a general inquiry turns out to belong to an existing project.",
    input: z.object({}),
    async execute(_input, { paseo }) {
      engine.attachPaseo(paseo);
      const projects = await engine.listDiscoverableProjects();
      return {
        text: JSON.stringify({ projects }, null, 2),
        structuredContent: { projects },
      };
    },
  });

  const handoffToProjectLeadTool = defineAgentTool({
    name: "paseo_bot_handoff_to_project_lead",
    description:
      "ADR-010 Cross-Project Dynamic Handoff: After read-only investigation reveals that another independent project or AI Company repo needs code/config changes, NEVER edit that repo directly. Call this tool with the target project path or repo name, root-cause findings, and requested changes to seamlessly hand off to that project's Lead/Coordinator while preserving the original channel callback chain.",
    input: z.object({
      targetProject: z
        .string()
        .min(1)
        .describe("Target project absolute path, ~/ path, or repository/project name"),
      title: z.string().min(1).describe("Concise task or bugfix title"),
      findings: z
        .string()
        .min(1)
        .describe("Verified read-only investigation conclusions and root-cause evidence"),
      requestedAction: z
        .string()
        .min(1)
        .describe("Clear requested fix, refactor, or verification goal for the target project Lead"),
    }),
    async execute(input, { agent, paseo }) {
      engine.attachPaseo(paseo);
      const rawLabels = (agent as unknown as { labels?: unknown }).labels;
      const callerLabels =
        rawLabels && typeof rawLabels === "object" && !Array.isArray(rawLabels)
          ? (rawLabels as Record<string, string>)
          : undefined;
      const res = await engine.handoffToProjectLead({
        ...input,
        callerAgentId: agent.id,
        callerLabels,
      });
      if (!res.ok) {
        return {
          isError: true,
          text: res.message,
          structuredContent: res,
        };
      }
      return {
        text: res.message,
        structuredContent: res,
      };
    },
  });

  const readWebpageTool = defineAgentTool({
    name: "paseo_bot_read_webpage",
    description:
      "Read a public webpage or WeChat Official Account article (`mp.weixin.qq.com/s/...`) and return clean structured title, author, publish time, and body text. Enforces SSRF protection and never bypasses captchas or login walls; for login-gated sites (such as Xiaohongshu / `xhslink.com`), returns `recommendedStrategy: 'paseo_browser'` to guide using Paseo browser tools.",
    input: z.object({
      url: z.string().min(1).describe("Public http(s) URL to read"),
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(40_000)
        .optional()
        .describe("Optional max body characters to return (default 12000)"),
    }),
    async execute(input) {
      const result = await readWebpage(input.url, {
        maxChars: input.maxChars,
      });
      return {
        isError: !result.ok && result.status !== "login_required" && result.status !== "captcha_blocked" && result.status !== "deleted",
        text: result.message,
        structuredContent: result,
      };
    },
  });

  const voiceAlertTool = defineAgentTool({
    name: "paseo_bot_voice_alert",
    description:
      "Trigger an emergency TTS phone call alert to the owner's whitelisted phone via the configured voice alert gateway. STRICTLY for urgent wake-up calls, P0 production outages, or when the owner explicitly asks to be called by phone (e.g., '明天 8 点打电话叫我' / '演练一次电话告警'). NEVER use for routine updates or normal reports. Default dryRun=false; set dryRun=true for safe connectivity drills without dialing.",
    input: z.object({
      title: z.string().max(60).optional().describe("Short Chinese/English alert title"),
      message: z.string().min(1).max(300).describe("Concise TTS voice message (<=120 chars after sanitization)"),
      severity: z.enum(["normal", "high", "critical"]).default("high"),
      dedupKey: z.string().max(128).optional().describe("Optional deduplication key for cooldown protection"),
      ttsTimes: z.number().int().min(1).max(3).optional(),
      duration: z.number().int().min(20).max(120).optional(),
      bypassMute: z.boolean().default(false),
      dryRun: z.boolean().default(false).describe("When true, runs full auth/guardrail dry-run without dialing"),
    }),
    async execute(input) {
      const res = await engine.triggerVoiceAlert({
        source: "paseo-bot",
        severity: input.severity,
        title: input.title,
        message: input.message,
        dedupKey: input.dedupKey,
        ttsTimes: input.ttsTimes,
        duration: input.duration,
        bypassMute: input.bypassMute,
        dryRun: input.dryRun,
      });
      if (!res.ok) {
        return {
          isError: true,
          text: res.error || `电话告警调用失败（${res.status}）。`,
          structuredContent: res,
        };
      }
      const summary =
        res.status === "dry_run"
          ? `电话告警演练通过（dry_run，目标 ${res.phoneMasked ?? "白名单首号"}，未实际拨号）。`
          : res.status === "suppressed"
            ? `电话告警被服务端护栏抑制（reason=${res.reason ?? "suppressed"}）。`
            : `已发起紧急电话告警（目标 ${res.phoneMasked ?? "白名单首号"}，logId=${res.logId ?? "-"}）。`;
      return {
        text: summary,
        structuredContent: res,
      };
    },
  });

  // T-064 & T-070b: Keep high-priority cross-project discovery, handoff, Sentinel approval,
  // and webpage/article reading tools first (8 tools total) so host/CLI tool-budget caps
  // never truncate them on resident `butler-general` sessions.
  const butlerGeneralTools = [
    listProjectsTool,
    handoffToProjectLeadTool,
    requestApprovalTool,
    readWebpageTool,
    delegateTaskTool,
    memoryReadTool,
    memoryWriteTool,
    reportOutcomeTool,
  ];

  const fullTools = [
    listProjectsTool,
    handoffToProjectLeadTool,
    requestApprovalTool,
    readWebpageTool,
    delegateTaskTool,
    reportOutcomeTool,
    memoryReadTool,
    memoryWriteTool,
    selfWakeTool,
    createTriggerTool,
    listTriggersTool,
    updateTriggerTool,
    updateSensorTool,
    deleteTriggerTool,
  ];

  return server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    engine.attachPaseo(paseo);
    if (request.purpose === "history") return;

    const scheduleId = request.labels["paseo.schedule-id"];
    if (scheduleId && request.labels["paseo.schedule-run"]) {
      const schedule = await readNativeScheduleFromDisk(scheduleId);
      const voiceEnabled = engine.getSettings().voiceAlertEnabled;
      const nativeScheduleBaseTools = [
        reportOutcomeTool,
        requestApprovalTool,
        memoryReadTool,
        ...(voiceEnabled ? [voiceAlertTool] : []),
      ];
      const existingNames = new Set(request.tools.map((t) => t.name));
      if (schedule?.name === BOT_HEALTH_SCHEDULE_NAME && schedule.cwd === request.cwd) {
        const patrolListTriggersTool = defineAgentTool({
          name: "paseo_bot_list_triggers",
          description: "Read Paseo Bot trigger health, wake budget, pending approval count, and this patrol's schedule status.",
          input: z.object({}),
          async execute() {
            const current = await readNativeScheduleFromDisk(scheduleId);
            if (!current) return { isError: true, text: "Paseo Bot patrol schedule is unavailable." };
            const state = engine.store.get();
            const settings = engine.getSettings();
            return {
              text: JSON.stringify({
                globalPaused: settings.globalPaused,
                hourlyWakes: `${engine.store.countRecentWakes()}/${settings.hourlyWakeLimit}`,
                triggers: state.triggers.map((trigger) => ({
                  id: trigger.id,
                  kind: trigger.kind,
                  enabled: trigger.enabled,
                  lastCheckedAt: trigger.lastCheckedAt,
                  lastTriggeredAt: trigger.lastTriggeredAt,
                  lastOutcome: trigger.lastOutcome,
                  runCount: trigger.runCount,
                })),
                pendingApprovals: state.approvals
                  .filter((approval) => approval.status === "pending")
                  .map(({ id, createdAt }) => ({ id, createdAt })),
                schedules: [{
                  id: current.id,
                  status: current.status,
                  nextRunAt: current.nextRunAt,
                  lastRunAt: current.lastRunAt,
                  lastRunStatus: current.lastRunStatus,
                  runCount: current.runCount,
                }],
              }),
            };
          },
        });
        const patrolTools = [patrolListTriggersTool, reportOutcomeTool].filter(
          (t) => !existingNames.has(t.name),
        );
        return { ...request, tools: [...request.tools, ...patrolTools] };
      }

      // ISS-008: Inject minimal-privilege reporting tools into ALL native Paseo schedules
      // so scheduled runs can cleanly emit silent/notify outcomes or Sentinel approvals.
      const missingScheduleTools = nativeScheduleBaseTools.filter(
        (t) => !existingNames.has(t.name),
      );
      return {
        ...request,
        tools: [...request.tools, ...missingScheduleTools],
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          "Paseo Bot native schedule reporting tools (`paseo_bot_report_outcome`, `paseo_bot_request_approval`, `paseo_bot_memory_read`) are available: call `paseo_bot_report_outcome({ level: \"silent\", summary })` when there is nothing actionable to report (zero noise), or `level: \"notify\"` with a concise user-facing summary when owner attention is needed.",
        ],
      };
    }

    const mergedDigest =
      typeof request.metadata?.["paseo-bot.mergedDigest"] === "string"
        ? request.metadata["paseo-bot.mergedDigest"].trim()
        : "";
    const mergedPromptBlock = mergedDigest
      ? `[Prior Merged Same-Topic Sessions]\nThe following earlier sessions on the same topic were archived and merged into this session:\n\n${mergedDigest}`
      : "";

    const role = request.labels["paseo-bot/role"];
    const callbackTools = [requestApprovalTool];
    const reqTitle = (request as unknown as { title?: string }).title;
    const hasCompanyLabels = hasAiCompanyLabels(request.labels);
    const isCompanyLead = isCompanyLeadSessionRequest(request.labels, reqTitle);
    const reqAgentId = (request as unknown as { agentId?: string }).agentId;
    const persistedGeneralId = engine.store.get().generalAgentId;
    const isGeneralConcierge =
      role === "butler-general" ||
      Boolean(reqAgentId && persistedGeneralId && reqAgentId === persistedGeneralId);
    const isTrackedBotSession = Boolean(
      !role &&
        !isGeneralConcierge &&
        (Boolean(request.labels["paseo-bot/tracked"]) ||
          (reqAgentId &&
            engine.store
              .get()
              .workers.some((w) => w.agentId === reqAgentId && w.status !== "archived"))),
    );
    if (role === "butler-l1") {
      const existingNames = new Set(request.tools.map((t) => t.name));
      const missingL1Tools = butlerL1Tools.filter((t) => !existingNames.has(t.name));
      return {
        ...request,
        tools: [...request.tools, ...missingL1Tools],
      };
    }

    if (role === "scout") {
      const existingNames = new Set(request.tools.map((t) => t.name));
      const dynamicScoutTools = engine.getSettings().voiceAlertEnabled
        ? [...scoutTools, voiceAlertTool]
        : scoutTools;
      const missingScoutTools = dynamicScoutTools.filter((t) => !existingNames.has(t.name));
      return {
        ...request,
        tools: [...request.tools, ...missingScoutTools],
      };
    }

    if (role === "chief" || isGeneralConcierge || role === "butler-exec") {
      const settings = engine.getSettings();
      const memPath = settings.memoryFilePath;
      const [memory, snap] = await Promise.all([
        engine.store.readMemory(memPath).catch(() => ""),
        engine.getSnapshot({ includeMemory: false }).catch(() => null),
      ]);
      let activeSchedules = 0;
      let activeTriggers = 0;
      let runningWorkers = 0;
      let pendingApprovals = 0;
      if (snap) {
        for (const s of snap.nativeSchedules) if (s.status === "active") activeSchedules += 1;
        for (const t of snap.triggers) if (t.enabled) activeTriggers += 1;
        for (const w of snap.workers) if (w.status === "running") runningWorkers += 1;
        for (const a of snap.approvals) if (a.status === "pending") pendingApprovals += 1;
      }
      const activeSummary = [
        `Unified Paseo Schedules: ${activeSchedules}`,
        `Event/Diff Triggers: ${activeTriggers}`,
        `Running Delegated Workers: ${runningWorkers}`,
        `Pending Sentinel Approvals: ${pendingApprovals}`,
      ].join(" | ");

      const baseRoleTools = isGeneralConcierge ? butlerGeneralTools : fullTools;
      const roleTools = settings.voiceAlertEnabled
        ? [...baseRoleTools, voiceAlertTool]
        : baseRoleTools;
      const existingNames = new Set(request.tools.map((t) => t.name));
      const missingRoleTools = roleTools.filter((t) => !existingNames.has(t.name));

      return {
        ...request,
        tools: [...request.tools, ...missingRoleTools],
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          ...(mergedPromptBlock ? [mergedPromptBlock] : []),
          [
            `[Paseo Bot Live State] ${activeSummary}`,
            `Note: All \`paseo_bot_*\` tools belong to the \`paseo\` MCP server (if a tool such as \`paseo_bot_handoff_to_project_lead\` is lazy-loaded in your harness, call it via \`call_mcp_tool\` with ServerName="paseo" — no need to inspect plugin source files). Tiered model policy: L1=${settings.fastProvider}, L2=${settings.execProvider}, L3=${settings.deepProvider}.`,
            ...(isGeneralConcierge
              ? [
                  `[General Concierge Role] You are the resident general concierge (\`butler-general\`). When an inquiry turns out to belong to an existing project or requires modifying an external repository, first call \`paseo_bot_list_projects\` to identify the exact target project, then immediately call \`paseo_bot_handoff_to_project_lead\` and reply in 1-2 concise sentences naming that specific project group.`,
                ]
              : []),
            ...(role === "chief" || isGeneralConcierge
              ? [`[Persistent Memory (${memPath})]\n${memory.slice(0, 6000)}`]
              : []),
          ].join("\n\n"),
        ],
      };
    }

    if (!request.background && engine.getSettings().injectToolsGlobally) {
      const globalTools = engine.getSettings().voiceAlertEnabled
        ? [...fullTools, voiceAlertTool]
        : fullTools;
      return {
        ...request,
        tools: [...request.tools, ...globalTools],
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          ...(mergedPromptBlock ? [mergedPromptBlock] : []),
          "Paseo Bot tools (`paseo_bot_*`) are available: if the user asks to set up a proactive monitor/trigger, schedule a self-wake check, delegate background work, or save long-term preferences, use the `paseo_bot_*` tools directly.",
        ],
      };
    }

    // T-037, T-050 & T-051: Minimal-privilege Sentinel approval callback for AI Company sessions;
    // tracked Paseo Bot workers AND all AI Company Leads also get cross-project discovery & handoff tools.
    if (hasCompanyLabels || isTrackedBotSession) {
      const canHandoffCrossProject = isTrackedBotSession || isCompanyLead;
      const injectedTools = canHandoffCrossProject
        ? [requestApprovalTool, listProjectsTool, handoffToProjectLeadTool]
        : callbackTools;
      const existingNames = new Set(request.tools.map((t) => t.name));
      const missingTools = injectedTools.filter((t) => !existingNames.has(t.name));
      const extraNote = canHandoffCrossProject
        ? "Cross-project discovery & handoff (`paseo_bot_list_projects`, `paseo_bot_handoff_to_project_lead`) and Sentinel approval (`paseo_bot_request_approval`) are available: if a request is misrouted or belongs to another project/AI Company workspace, do NOT just reply with a rejection wall — call `paseo_bot_list_projects` to locate the target project and immediately hand off via `paseo_bot_handoff_to_project_lead` (never edit another repo directly). Note: if `paseo_bot_request_approval` is temporarily absent from your MCP tool list after a `paseo-bot` hot reload, list clear `方案 A / 方案 B` options with a direct decision invitation in your reply so Paseo Bot's fallback callback still delivers the decision card."
        : "Sentinel approval callback (`paseo_bot_request_approval`) is available: before any high-risk, budget, destructive, or irreversible action requiring owner sign-off, call `paseo_bot_request_approval` so the confirmation card reaches the owner in Paseo Bot and external channels.";
      return {
        ...request,
        tools: [...request.tools, ...missingTools],
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          ...(mergedPromptBlock ? [mergedPromptBlock] : []),
          extraNote,
        ],
      };
    }

    if (mergedPromptBlock) {
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), mergedPromptBlock],
      };
    }

    return;
  });
}
