import crypto from "node:crypto";
import type http from "node:http";
import type { PaseoApi } from "@getpaseo/client";
import type {
  ApprovalRisk,
  InboundChannelMessageInput,
  InboundChannelMessageOutput,
} from "../shared/contracts.ts";
import type { BotSettings } from "../shared/settings.ts";
import {
  renderApprovalAlreadyDecidedHtml,
  renderApprovalExpiredHtml,
  renderApprovalNotFoundHtml,
  renderApprovalPendingHtml,
  type ApprovalLinkStore,
  type SlidingWindowRateLimiter,
} from "./approval-links.ts";
import {
  validateInboundImages,
  verifyBearerToken,
  type ChannelBridgeController,
} from "./bridge.ts";
import {
  MAX_WEBHOOK_EMAIL_BODY_BYTES,
  verifyWebhookEmailSecret,
  type WebhookEmailIngestPayload,
} from "./sensors.ts";
import type { BotStateStore, PersistedBotState } from "./storage.ts";

export interface ExternalQueryInput {
  channel?: string;
  groupId?: string;
  groupName?: string;
  senderId?: string;
  senderName?: string;
  topic?: string;
  messageId?: string;
  text: string;
  replyInstruction?: string;
}

export type ProjectDispatchMode = "read_only_qa" | "coordinator_prompt";

export interface BotHttpServerHost {
  readonly settings: BotSettings;
  readonly paseo: PaseoApi | null;
  readonly store: BotStateStore;
  readonly bridge: ChannelBridgeController;
  readonly approvalLinks: ApprovalLinkStore;
  readonly approvalRateLimiter: SlidingWindowRateLimiter;
  readonly approvalLinkNowProvider: () => number;
  getEffectiveButlerName(state?: PersistedBotState): string;
  compileRegex(pattern?: string): RegExp | null;
  resolveApproval(input: {
    id: string;
    decision: "approved" | "rejected";
    note?: string;
    editedFollowUpPrompt?: string;
    promoteTrust?: boolean;
  }): Promise<{ ok: boolean; executionAgentId?: string; promotedTriggerName?: string }>;
  forwardDecisionToDownstream(
    callbackId: string,
    targetAgentId: string,
    taskTitle: string,
    directiveText: string,
    ctx: {
      originChannel: string;
      externalMessageId?: string;
      butlerName: string;
      emitOutbound: boolean;
      persistToStream?: boolean;
    },
  ): Promise<{ replyMessageId: string; replyText: string; targetAgentId?: string }>;
  emitDecisionReplyAck(
    replyText: string,
    ctx: {
      originChannel: string;
      externalMessageId?: string;
      butlerName: string;
      emitOutbound: boolean;
      persistToStream?: boolean;
      clearUnread?: boolean;
      approvalId?: string;
      workerNextStatus?: "running" | "completed";
    },
    targetAgentId?: string,
  ): Promise<{ replyMessageId: string; replyText: string; targetAgentId?: string }>;
  handleInboundChannelMessage(
    input: InboundChannelMessageInput,
  ): Promise<InboundChannelMessageOutput>;
  createExternalApproval(input: {
    title: string;
    summary: string;
    riskLevel?: ApprovalRisk;
    bypassQuietHours?: boolean;
    targetAgentId?: string;
    cwd?: string;
    suggestedAction?: string;
  }): Promise<{ ok: true; approvalId: string; shortCode: string }>;
  dispatchToProjectCoordinator(input: {
    targetCwd?: string;
    prompt?: string;
    mode?: ProjectDispatchMode;
    externalQuery?: ExternalQueryInput;
    dedupKey?: string;
    sourceLabel?: string;
  }): Promise<{
    statusCode: 200 | 202 | 400 | 404 | 502 | 503;
    body: Record<string, unknown>;
  }>;
  ingestWebhookEmail(payload: WebhookEmailIngestPayload): Promise<{
    statusCode: 200 | 202 | 404;
    body: Record<string, unknown>;
  }>;
  dispatchTrigger(
    id: string,
    opts?: { reason: string; detail: string; manual?: boolean },
  ): Promise<{ ok: boolean; message: string }>;
}

export async function handleBotHttpRequest(
  host: BotHttpServerHost,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const sendJson = (code: number, payload: unknown) => {
    if (res.headersSent) return;
    res.statusCode = code;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify(payload));
  };

  const rawUrl = req.url ?? "/";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    sendJson(400, { ok: false, error: "Invalid request URL" });
    return;
  }
  if (parsedUrl.pathname === "/health") {
    sendJson(200, { ok: true, plugin: "paseo-bot", paused: host.settings.globalPaused });
    return;
  }

  // T-046 / ADR-015: Public 24h Magic Approval Link routes (/a/:token & /a/:token/decide)
  if (parsedUrl.pathname.startsWith("/a/")) {
    const sendHtml = (code: number, html: string) => {
      if (res.headersSent) return;
      res.statusCode = code;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("x-frame-options", "DENY");
      res.setHeader("referrer-policy", "no-referrer");
      res.end(html);
    };

    const cfIp = typeof req.headers["cf-connecting-ip"] === "string" ? req.headers["cf-connecting-ip"].trim() : "";
    const xff = typeof req.headers["x-forwarded-for"] === "string"
      ? req.headers["x-forwarded-for"].split(",")[0]?.trim() ?? ""
      : "";
    const clientIp = cfIp || xff || req.socket?.remoteAddress || "unknown";
    const rate = host.approvalRateLimiter.allow(clientIp);
    if (!rate.allowed) {
      if (rate.retryAfterSec) res.setHeader("retry-after", String(rate.retryAfterSec));
      sendJson(429, { ok: false, error: "Too many requests, please retry shortly." });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const getMatch = /^\/a\/([A-Za-z0-9_-]{20,128})\/?$/.exec(parsedUrl.pathname);
    if (getMatch && method === "GET") {
      // Strictly read-only GET: never mutates approval/link state
      const token = getMatch[1];
      const rec = await host.approvalLinks.getByToken(token);
      if (!rec) {
        sendHtml(404, renderApprovalNotFoundHtml());
        return;
      }
      if (rec.status === "superseded" || (rec.status === "pending" && host.approvalLinks.isExpired(rec))) {
        sendHtml(410, renderApprovalExpiredHtml(rec));
        return;
      }
      if (rec.status !== "pending") {
        sendHtml(200, renderApprovalAlreadyDecidedHtml(rec));
        return;
      }
      const nonce = host.approvalLinks.issueNonce(token);
      sendHtml(200, renderApprovalPendingHtml(rec, nonce, host.approvalLinkNowProvider()));
      return;
    }

    const postMatch = /^\/a\/([A-Za-z0-9_-]{20,128})\/decide\/?$/.exec(parsedUrl.pathname);
    if (postMatch && method === "POST") {
      const token = postMatch[1];
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (!contentType.includes("application/json")) {
        sendJson(415, { ok: false, error: "Content-Type must be application/json" });
        return;
      }

      const maxDecideBytes = 32 * 1024;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxDecideBytes) {
          res.setHeader("connection", "close");
          sendJson(413, { ok: false, error: "Payload too large" });
          req.resume();
          return;
        }
        chunks.push(buf);
      }

      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          sendJson(400, { ok: false, error: "Invalid JSON payload" });
          return;
        }
        body = parsed as Record<string, unknown>;
      } catch {
        sendJson(400, { ok: false, error: "Invalid JSON payload" });
        return;
      }

      const nonce = typeof body.nonce === "string" ? body.nonce.trim() : "";
      if (!host.approvalLinks.verifyAndConsumeNonce(token, nonce)) {
        sendJson(403, { ok: false, error: "Invalid or expired page nonce. Please refresh the page." });
        return;
      }

      const rawAction = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
      if (rawAction !== "approve" && rawAction !== "reject" && rawAction !== "choose") {
        sendJson(400, { ok: false, error: "action must be approve, reject, or choose" });
        return;
      }
      const optionId = typeof body.optionId === "string" ? body.optionId.trim() : undefined;
      const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";

      const preRec = await host.approvalLinks.getByToken(token);
      const chosenOpt =
        rawAction === "choose" && preRec
          ? preRec.options.find((o) => o.id.toLowerCase() === (optionId ?? "").toLowerCase())
          : undefined;
      const decisionText =
        rawAction === "approve"
          ? "批准执行"
          : rawAction === "reject"
            ? "已驳回 / 取消"
            : chosenOpt
              ? `选择 ${chosenOpt.label}`
              : optionId
                ? `选${optionId}`
                : "已选择方案";

      const claim = await host.approvalLinks.tryClaimDecision(token, {
        action: rawAction,
        optionId,
        decisionText,
        note: note || undefined,
      });
      if (!claim.ok) {
        if (claim.reason === "not_found") {
          sendJson(404, { ok: false, error: "Approval link not found" });
        } else if (claim.reason === "expired" || claim.reason === "superseded") {
          sendJson(410, {
            ok: false,
            error: "该审批链接已过期，请在外部聊天通道或 Paseo Bot 对话流中引用原消息回复「重新生成链接」。",
          });
        } else {
          sendJson(409, {
            ok: false,
            error: `该审批已完成处理（结果：${claim.record?.decisionText || "已处理"}），无需重复提交。`,
          });
        }
        return;
      }

      const rec = claim.record;
      const state = await host.store.load();
      const butlerName = host.getEffectiveButlerName(state);
      const ackCtx = {
        originChannel: "magic_link",
        butlerName,
        emitOutbound: true,
      };

      // Dispatch decision downstream based on kind
      if (rec.kind === "approval" && rec.approvalId) {
        const decisionVal = rawAction === "reject" ? "rejected" : "approved";
        const noteLine = note
          ? `Via magic_link (${decisionText}) · 批示：${note}`
          : `Via magic_link (${decisionText})`;
        const resolveRes = await host.resolveApproval({
          id: rec.approvalId,
          decision: decisionVal,
          note: noteLine,
        });
        host.bridge.consumeDecisionCallback(rec.itemId);
        host.bridge.consumeApprovalShortCode(rec.approvalId);
        if (rec.agentId && host.paseo && !resolveRes.executionAgentId) {
          const instruction =
            decisionVal === "approved"
              ? `[来自临时审批链接的老板确认]\n老板已确认「${rec.title}」（${decisionText}）${note ? `\n补充批示：${note}` : ""}\n请继续执行。`
              : `[来自临时审批链接的老板驳回]\n老板已拒绝/取消「${rec.title}」${note ? `\n补充批示：${note}` : ""}\n请停止该操作。`;
          await host.paseo.agents.ref(rec.agentId).send(instruction).catch(() => undefined);
        }
        const ackText =
          decisionVal === "approved"
            ? `已通过审批链接确认「${rec.title}」（${decisionText}）${note ? `，批示：${note}` : ""}，正在继续执行。`
            : `已通过审批链接取消「${rec.title}」${note ? `，备注：${note}` : ""}。`;
        await host.emitDecisionReplyAck(
          ackText,
          {
            ...ackCtx,
            approvalId: rec.approvalId,
            workerNextStatus: decisionVal === "approved" ? "running" : "completed",
          },
          rec.agentId,
        );
        sendJson(200, { ok: true, status: rec.status, message: ackText });
        return;
      }

      if (rec.kind === "decision" && rec.agentId) {
        const directive =
          rawAction === "reject"
            ? `取消/中止当前方案${note ? `（补充批示：${note}）` : ""}`
            : `${decisionText}${note ? `（补充批示：${note}）` : ""}`;
        const forwarded = await host.forwardDecisionToDownstream(
          rec.itemId,
          rec.agentId,
          rec.title,
          directive,
          ackCtx,
        );
        sendJson(200, { ok: true, status: rec.status, message: forwarded.replyText });
        return;
      }

      if (rec.kind === "permission" && rec.agentId) {
        host.bridge.consumeDecisionCallback(rec.itemId);
        const instruction =
          rawAction === "reject"
            ? `[来自临时审批链接的老板拒绝]\n老板已取消「${rec.title}」的权限请求${note ? `\n备注：${note}` : ""}，请停止该操作。`
            : `[来自临时审批链接的老板授权]\n老板已放行「${rec.title}」${note ? `\n批示：${note}` : ""}，请继续推进。`;
        if (host.paseo) {
          await host.paseo.agents.ref(rec.agentId).send(instruction).catch(() => undefined);
        }
        const ackText =
          rawAction === "reject"
            ? `已通过审批链接拒绝「${rec.title}」。`
            : `已通过审批链接放行「${rec.title}」，下游正在继续执行。`;
        await host.emitDecisionReplyAck(
          ackText,
          {
            ...ackCtx,
            workerNextStatus: rawAction === "reject" ? "completed" : "running",
          },
          rec.agentId,
        );
        sendJson(200, { ok: true, status: rec.status, message: ackText });
        return;
      }

      sendJson(200, { ok: true, status: rec.status, message: `已记录决策：${decisionText}` });
      return;
    }

    sendHtml(404, renderApprovalNotFoundHtml());
    return;
  }

  if (parsedUrl.pathname === "/api/approval" && (req.method ?? "POST").toUpperCase() === "POST") {
    if (
      !verifyBearerToken(
        typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        host.settings.channelBridgeInboundToken,
      )
    ) {
      sendJson(401, { ok: false, error: "Unauthorized" });
      return;
    }

    const maxApprovalBytes = 256 * 1024;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxApprovalBytes) {
        res.setHeader("connection", "close");
        sendJson(413, { ok: false, error: "Payload exceeds maximum allowed size" });
        req.resume();
        return;
      }
      chunks.push(buf);
    }

    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        sendJson(400, { ok: false, error: "Request body must be a JSON object" });
        return;
      }
      body = parsed as Record<string, unknown>;
    } catch {
      sendJson(400, { ok: false, error: "Invalid JSON body" });
      return;
    }

    const title = typeof body.title === "string" ? body.title.trim() : "";
    const summary = typeof body.summary === "string" ? body.summary.trim() : "";
    if (!title || !summary) {
      sendJson(400, { ok: false, error: "title and summary are required" });
      return;
    }

    const rawRisk = typeof body.riskLevel === "string" ? body.riskLevel.trim().toLowerCase() : "";
    const riskLevel: ApprovalRisk =
      rawRisk === "low" || rawRisk === "medium" || rawRisk === "high" ? rawRisk : "high";

    const result = await host.createExternalApproval({
      title,
      summary,
      riskLevel,
      bypassQuietHours:
        typeof body.bypassQuietHours === "boolean" ? body.bypassQuietHours : undefined,
      targetAgentId:
        typeof body.targetAgentId === "string" ? body.targetAgentId.trim() : undefined,
      cwd: typeof body.cwd === "string" ? body.cwd.trim() : undefined,
      suggestedAction:
        typeof body.suggestedAction === "string" ? body.suggestedAction.trim() : undefined,
    });
    sendJson(201, result);
    return;
  }

  if (
    parsedUrl.pathname === "/api/project-dispatch" &&
    (req.method ?? "POST").toUpperCase() === "POST"
  ) {
    if (
      !host.settings.channelBridgeEnabled ||
      !verifyBearerToken(
        typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        host.settings.channelBridgeInboundToken,
      )
    ) {
      sendJson(401, { ok: false, error: "Unauthorized" });
      return;
    }

    const maxDispatchBytes = 128 * 1024;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxDispatchBytes) {
        res.setHeader("connection", "close");
        sendJson(413, { ok: false, error: "Payload exceeds 128 KiB limit" });
        req.resume();
        return;
      }
      chunks.push(buf);
    }

    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        sendJson(400, { ok: false, error: "Request body must be a JSON object" });
        return;
      }
      body = parsed as Record<string, unknown>;
    } catch {
      sendJson(400, { ok: false, error: "Invalid JSON body" });
      return;
    }

    const rawMode = typeof body.mode === "string" ? body.mode.trim() : "";
    if (rawMode && rawMode !== "read_only_qa" && rawMode !== "coordinator_prompt") {
      sendJson(400, {
        ok: false,
        error: "mode must be 'read_only_qa' or 'coordinator_prompt'",
      });
      return;
    }
    const mode: ProjectDispatchMode =
      rawMode === "coordinator_prompt" ? "coordinator_prompt" : "read_only_qa";

    const targetCwd = typeof body.targetCwd === "string" ? body.targetCwd.trim() : "";
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";

    let externalQuery: ExternalQueryInput | undefined;
    if (body.externalQuery !== undefined) {
      if (
        !body.externalQuery ||
        typeof body.externalQuery !== "object" ||
        Array.isArray(body.externalQuery)
      ) {
        sendJson(400, { ok: false, error: "externalQuery must be a JSON object" });
        return;
      }
      const eq = body.externalQuery as Record<string, unknown>;
      const eqText = typeof eq.text === "string" ? eq.text.trim() : "";
      if (!eqText) {
        sendJson(400, { ok: false, error: "externalQuery.text is required" });
        return;
      }
      const cleanOpt = (v: unknown, maxLen: number): string | undefined => {
        if (typeof v !== "string") return undefined;
        const t = v.trim();
        return t ? t.slice(0, maxLen) : undefined;
      };
      externalQuery = {
        channel: cleanOpt(eq.channel, 64),
        groupId: cleanOpt(eq.groupId, 128),
        groupName: cleanOpt(eq.groupName, 128),
        senderId: cleanOpt(eq.senderId, 128),
        senderName: cleanOpt(eq.senderName, 128),
        topic: cleanOpt(eq.topic, 128),
        messageId: cleanOpt(eq.messageId, 128),
        text: eqText.slice(0, 16_000),
        replyInstruction: cleanOpt(eq.replyInstruction, 800),
      };
    }

    if (mode === "coordinator_prompt") {
      if (!targetCwd || !prompt) {
        sendJson(400, {
          ok: false,
          error: "targetCwd and prompt are required for mode='coordinator_prompt'",
        });
        return;
      }
    } else if (!externalQuery && !prompt) {
      sendJson(400, {
        ok: false,
        error: "externalQuery.text or prompt is required for mode='read_only_qa'",
      });
      return;
    }

    const dedupKey =
      typeof body.dedupKey === "string" && body.dedupKey.trim()
        ? body.dedupKey.trim().slice(0, 200)
        : undefined;
    const sourceLabel =
      typeof body.sourceLabel === "string" && body.sourceLabel.trim()
        ? body.sourceLabel.trim().slice(0, 80)
        : undefined;

    const result = await host.dispatchToProjectCoordinator({
      targetCwd: targetCwd || undefined,
      prompt: prompt || undefined,
      mode,
      externalQuery,
      dedupKey,
      sourceLabel,
    });
    sendJson(result.statusCode, result.body);
    return;
  }

  if (
    parsedUrl.pathname === "/api/sensors/email" &&
    (req.method ?? "POST").toUpperCase() === "POST"
  ) {
    const authRes = verifyWebhookEmailSecret(
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      typeof req.headers["x-paseo-webhook-secret"] === "string"
        ? req.headers["x-paseo-webhook-secret"]
        : undefined,
      host.settings,
    );
    if (!authRes.ok) {
      sendJson(authRes.statusCode, { ok: false, error: authRes.error || "Unauthorized" });
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_WEBHOOK_EMAIL_BODY_BYTES) {
        res.setHeader("connection", "close");
        sendJson(413, { ok: false, error: "Payload exceeds 64KB limit" });
        req.resume();
        return;
      }
      chunks.push(buf);
    }

    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        sendJson(400, { ok: false, error: "Request body must be a JSON object" });
        return;
      }
      body = parsed as Record<string, unknown>;
    } catch {
      sendJson(400, { ok: false, error: "Invalid JSON body" });
      return;
    }

    const from = typeof body.from === "string" ? body.from.trim() : "";
    const subject = typeof body.subject === "string" ? body.subject.trim() : "";
    const snippet = typeof body.snippet === "string" ? body.snippet.trim() : "";
    if (!from && !subject && !snippet) {
      sendJson(400, { ok: false, error: "At least one of from, subject, or snippet is required" });
      return;
    }

    const result = await host.ingestWebhookEmail({
      sensorId: typeof body.sensorId === "string" ? body.sensorId.trim() : undefined,
      id: typeof body.id === "string" ? body.id.trim() : undefined,
      from,
      to: typeof body.to === "string" ? body.to.trim() : undefined,
      subject,
      snippet,
      date: typeof body.date === "string" ? body.date.trim() : undefined,
      linkUrl: typeof body.linkUrl === "string" ? body.linkUrl.trim() : undefined,
      labels: Array.isArray(body.labels)
        ? body.labels.filter((l): l is string => typeof l === "string")
        : undefined,
    });

    sendJson(result.statusCode, result.body);
    return;
  }

  if (parsedUrl.pathname === "/inbound" && (req.method ?? "POST").toUpperCase() === "POST") {
    if (
      !host.settings.channelBridgeEnabled ||
      !verifyBearerToken(
        typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        host.settings.channelBridgeInboundToken,
      )
    ) {
      sendJson(401, { ok: false, error: "Unauthorized" });
      return;
    }

    const maxInboundBytes = 46 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxInboundBytes) {
        res.setHeader("connection", "close");
        sendJson(413, { ok: false, error: "Payload exceeds maximum allowed size" });
        req.resume();
        return;
      }
      chunks.push(buf);
    }

    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        sendJson(400, { ok: false, error: "Request body must be a JSON object" });
        return;
      }
      body = parsed as Record<string, unknown>;
    } catch {
      sendJson(400, { ok: false, error: "Invalid JSON body" });
      return;
    }

    const channel = typeof body.channel === "string" ? body.channel.trim() : "";
    if (!channel) {
      sendJson(400, { ok: false, error: "channel is required" });
      return;
    }
    const imgCheck = validateInboundImages(body.images);
    if (!imgCheck.ok) {
      sendJson(imgCheck.statusCode, { ok: false, error: imgCheck.error });
      return;
    }
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim() && imgCheck.images.length === 0) {
      sendJson(400, { ok: false, error: "text or at least one image is required" });
      return;
    }

    const result = await host.handleInboundChannelMessage({
      channel,
      senderId: typeof body.senderId === "string" ? body.senderId : undefined,
      senderName: typeof body.senderName === "string" ? body.senderName : undefined,
      externalMessageId:
        typeof body.externalMessageId === "string" ? body.externalMessageId : undefined,
      replyToExternalId:
        typeof body.replyToExternalId === "string" ? body.replyToExternalId : undefined,
      text,
      images: imgCheck.images.length > 0 ? (imgCheck.images as InboundChannelMessageInput["images"]) : undefined,
    });
    sendJson(202, result);
    return;
  }

  const match = /^\/hook\/([A-Za-z0-9_-]+)$/.exec(parsedUrl.pathname);
  if (!match) {
    sendJson(404, { ok: false, error: "Route not found. Use POST /hook/<webhookKey>" });
    return;
  }
  const webhookKey = match[1];

  const secret = host.settings.webhookSecret.trim();
  if (secret) {
    const headerSecret =
      String(req.headers["x-paseo-bot-secret"] ?? "").trim() ||
      String(req.headers.authorization ?? "")
        .replace(/^Bearer\s+/i, "")
        .trim();
    const expectedBuf = Buffer.from(secret, "utf8");
    const actualBuf = Buffer.from(headerSecret, "utf8");
    if (
      expectedBuf.length !== actualBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, actualBuf)
    ) {
      sendJson(401, { ok: false, error: "Invalid webhook secret" });
      return;
    }
  }

  if (host.settings.globalPaused) {
    sendJson(503, { ok: false, error: "Paseo Bot triggers are currently paused" });
    return;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > 256 * 1024) {
      res.setHeader("connection", "close");
      sendJson(413, { ok: false, error: "Payload exceeds 256 KiB limit" });
      req.resume();
      return;
    }
    chunks.push(buf);
  }
  const bodyText = Buffer.concat(chunks).toString("utf8").trim();
  const querySummary = parsedUrl.search ? `Query: ${parsedUrl.search}` : "";
  const detail = [bodyText, querySummary].filter(Boolean).join("\n") || "(empty webhook ping)";

  const trigger = host.store
    .get()
    .triggers.find(
      (t) => t.enabled && t.kind === "webhook" && t.webhookKey === webhookKey,
    );
  if (!trigger) {
    sendJson(404, { ok: false, error: `No active webhook trigger for key '${webhookKey}'` });
    return;
  }

  const matchRe = host.compileRegex(trigger.matchRegex);
  if (matchRe && !matchRe.test(detail)) {
    await host.store.mutateDeferred((draft) => {
      draft.routingTelemetry.l0Hits += 1;
    }, 15_000);
    sendJson(200, { ok: true, filtered: true, reason: "Did not match regex" });
    return;
  }

  void host.dispatchTrigger(trigger.id, {
    reason: "webhook",
    detail: `Inbound HTTP ${req.method ?? "POST"} /hook/${webhookKey}:\n${detail.slice(0, 6000)}`,
  });

  sendJson(202, { ok: true, queued: true, triggerId: trigger.id, name: trigger.name });
}
