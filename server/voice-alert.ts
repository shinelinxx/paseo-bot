export type VoiceAlertSeverity = "normal" | "high" | "critical";

export type VoiceAlertCallStatus =
  | "sent"
  | "dry_run"
  | "suppressed"
  | "failed"
  | "unconfigured";

export interface VoiceAlertConfig {
  enabled: boolean;
  baseUrl: string;
  token: string;
}

export interface VoiceAlertCallInput {
  source?: string;
  severity?: VoiceAlertSeverity;
  title?: string;
  message: string;
  dedupKey?: string;
  ttsTimes?: number;
  duration?: number;
  bypassMute?: boolean;
  dryRun?: boolean;
}

export interface VoiceAlertCallResult {
  ok: boolean;
  status: VoiceAlertCallStatus;
  suppressed?: boolean;
  reason?: string;
  phoneMasked?: string;
  ttsText?: string;
  logId?: number;
  deviceId?: number;
  statusCode?: number;
  latencyMs?: number;
  error?: string;
}

export interface VoiceAlertLogEntry {
  id?: number;
  createdAt?: number;
  source?: string;
  severity?: string;
  dedupKey?: string;
  phoneMasked?: string;
  ttsSummary?: string;
  status?: string;
  reason?: string;
}

export interface VoiceAlertStatusResult {
  ok: boolean;
  enabled: boolean;
  configured: boolean;
  muted?: boolean;
  dailyUsed?: number;
  dailyMax?: number;
  dedupSec?: number;
  minIntervalSec?: number;
  allowedPhonesMasked?: string[];
  recentLogs?: VoiceAlertLogEntry[];
  statusCode?: number;
  latencyMs?: number;
  error?: string;
}

export const DEFAULT_VOICE_ALERT_TIMEOUT_MS = 10_000;
export const MAX_VOICE_ALERT_TTS_CHARS = 120;

const URL_RE = /\bhttps?:\/\/[^\s<>()]+/giu;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(([^)]+)\)/gu;
const MARKDOWN_NOISE_RE = /[*#`~_>\[\]()]+/gu;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function cleanTtsFragment(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(MARKDOWN_LINK_RE, "$1")
    .replace(URL_RE, " ")
    .replace(MARKDOWN_NOISE_RE, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function truncateCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return chars.slice(0, Math.max(1, maxChars)).join("").trim();
}

/**
 * Sanitize and assemble TTS voice alert text:
 * strips URLs, Markdown syntax, and excess whitespace, formats as `{title}，{message}`,
 * and truncates cleanly to <= 120 characters.
 */
export function sanitizeVoiceAlertText(
  title: string | undefined,
  message: string,
  maxChars = MAX_VOICE_ALERT_TTS_CHARS,
): string {
  const cleanTitle = cleanTtsFragment(title);
  const cleanMsg = cleanTtsFragment(message);
  const combined =
    cleanTitle && cleanMsg
      ? cleanMsg.startsWith(cleanTitle)
        ? cleanMsg
        : `${cleanTitle}，${cleanMsg}`
      : cleanMsg || cleanTitle || "系统紧急提醒";
  return truncateCodePoints(combined, Math.max(1, maxChars));
}

export function normalizeVoiceAlertBaseUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = (raw ?? "").trim().replace(/\/+$/u, "");
  if (!trimmed) {
    return { ok: false, error: "未配置电话告警服务地址（voiceAlertBaseUrl）。" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "电话告警服务地址格式无效，仅支持 http:// 或 https://。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "电话告警服务地址仅允许 http:// 或 https:// 协议。" };
  }
  return { ok: true, url: trimmed };
}

export function redactVoiceAlertSecrets(text: string, token: string): string {
  const cleanToken = (token ?? "").trim();
  if (!cleanToken || !text) return text;
  return text.split(cleanToken).join("[REDACTED]");
}

function mapHttpErrorMessage(statusCode: number, fallbackDetail?: string): string {
  switch (statusCode) {
    case 401:
      return "电话告警鉴权失败（401）：X-Alert-Token 不匹配，请检查密钥配置。";
    case 403:
      return "电话告警被拒绝（403）：目标号码不在服务端白名单内。";
    case 429:
      return "已达今日电话告警外呼上限（429），今日不再拨打。";
    case 502:
      return "远端拨号设备离线或拨号失败（502）。";
    case 503:
      return "远端电话告警服务未就绪（503）：服务端未配置 BMALERTTOKEN 或 BMALERTPHONES。";
    default:
      return fallbackDetail
        ? `电话告警服务返回异常（HTTP ${statusCode}）：${fallbackDetail}`
        : `电话告警服务返回异常（HTTP ${statusCode}）。`;
  }
}

export class VoiceAlertClient {
  private readonly getConfig: () => VoiceAlertConfig;
  private readonly timeoutMs: number;

  constructor(
    getConfig: () => VoiceAlertConfig,
    options?: { timeoutMs?: number },
  ) {
    this.getConfig = getConfig;
    this.timeoutMs = Math.max(1_000, options?.timeoutMs ?? DEFAULT_VOICE_ALERT_TIMEOUT_MS);
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
  ): Promise<{ response: Response; latencyMs: number }> {
    const startedAt = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const response = await fetch(url, {
        ...init,
        signal: ctrl.signal,
      });
      return { response, latencyMs: Math.max(0, Date.now() - startedAt) };
    } finally {
      clearTimeout(timer);
    }
  }

  async callAlert(input: VoiceAlertCallInput): Promise<VoiceAlertCallResult> {
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      return {
        ok: false,
        status: "unconfigured",
        error: "紧急电话告警通道未开启（voiceAlertEnabled=false）。",
      };
    }

    const token = (cfg.token ?? "").trim();
    if (!token) {
      return {
        ok: false,
        status: "unconfigured",
        error: "未配置电话告警密钥（voiceAlertToken）。",
      };
    }

    const urlCheck = normalizeVoiceAlertBaseUrl(cfg.baseUrl);
    if (!urlCheck.ok) {
      return {
        ok: false,
        status: "unconfigured",
        error: urlCheck.error,
      };
    }

    const cleanTitle = truncateCodePoints(cleanTtsFragment(input.title), 40);
    const cleanMessage = sanitizeVoiceAlertText(undefined, input.message, MAX_VOICE_ALERT_TTS_CHARS);
    const ttsPreview = sanitizeVoiceAlertText(cleanTitle, input.message, MAX_VOICE_ALERT_TTS_CHARS);

    // Strictly honor upstream frozen contract: NEVER send `slot`, default `phone: ""`
    const payload = {
      source: (input.source ?? "paseo-bot").trim().slice(0, 64) || "paseo-bot",
      severity: input.severity ?? "high",
      title: cleanTitle,
      message: cleanMessage,
      dedup_key: (input.dedupKey ?? "").trim().slice(0, 128),
      phone: "",
      tts_times: clampInt(input.ttsTimes, 2, 1, 3),
      duration: clampInt(input.duration, 60, 20, 120),
      bypass_mute: Boolean(input.bypassMute),
      dry_run: Boolean(input.dryRun),
    };

    try {
      const { response, latencyMs } = await this.fetchWithTimeout(
        `${urlCheck.url}/api/alerts/call`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Alert-Token": token,
          },
          body: JSON.stringify(payload),
        },
      );

      let data: Record<string, unknown> | null = null;
      try {
        const parsed = (await response.json()) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        data = null;
      }

      if (response.status === 200 && data) {
        const rawStatus = typeof data.status === "string" ? data.status : "";
        const suppressed = Boolean(data.suppressed) || rawStatus === "suppressed";
        const phoneMasked = typeof data.phone_masked === "string" ? data.phone_masked : undefined;
        const ttsText = typeof data.tts_text === "string" ? data.tts_text : ttsPreview;
        const logId = typeof data.log_id === "number" ? data.log_id : undefined;
        const deviceId = typeof data.device_id === "number" ? data.device_id : undefined;
        const reason = typeof data.reason === "string" ? data.reason : undefined;

        if (data.ok === false || rawStatus === "failed") {
          const errRaw =
            typeof data.error === "string"
              ? data.error
              : typeof data.detail === "string"
                ? data.detail
                : "远端电话告警返回失败";
          return {
            ok: false,
            status: "failed",
            statusCode: 200,
            latencyMs,
            logId,
            deviceId,
            phoneMasked,
            ttsText,
            error: redactVoiceAlertSecrets(errRaw, token),
          };
        }

        const mappedStatus: VoiceAlertCallStatus = suppressed
          ? "suppressed"
          : rawStatus === "dry_run" || payload.dry_run
            ? "dry_run"
            : "sent";

        return {
          ok: true,
          status: mappedStatus,
          suppressed,
          reason,
          phoneMasked,
          ttsText,
          logId,
          deviceId,
          statusCode: 200,
          latencyMs,
        };
      }

      const detail =
        typeof data?.error === "string"
          ? data.error
          : typeof data?.detail === "string"
            ? data.detail
            : undefined;
      return {
        ok: false,
        status: "failed",
        statusCode: response.status,
        latencyMs,
        logId: typeof data?.log_id === "number" ? data.log_id : undefined,
        error: redactVoiceAlertSecrets(mapHttpErrorMessage(response.status, detail), token),
      };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === "AbortError";
      const rawMsg = isAbort
        ? `连接电话告警服务超时（>${Math.round(this.timeoutMs / 1000)}s），请检查 SSH 隧道状态。`
        : "无法连接电话告警服务，请检查本机 SSH 隧道或远端服务是否已启动。";
      return {
        ok: false,
        status: "failed",
        error: redactVoiceAlertSecrets(rawMsg, token),
      };
    }
  }

  async getStatus(): Promise<VoiceAlertStatusResult> {
    const cfg = this.getConfig();
    const token = (cfg.token ?? "").trim();
    const urlCheck = normalizeVoiceAlertBaseUrl(cfg.baseUrl);

    if (!token || !urlCheck.ok) {
      return {
        ok: false,
        enabled: cfg.enabled,
        configured: false,
        error: !urlCheck.ok ? urlCheck.error : "未配置电话告警密钥（voiceAlertToken）。",
      };
    }

    try {
      const { response, latencyMs } = await this.fetchWithTimeout(
        `${urlCheck.url}/api/alerts/status`,
        {
          method: "GET",
          headers: {
            "X-Alert-Token": token,
          },
        },
      );

      let data: Record<string, unknown> | null = null;
      try {
        const parsed = (await response.json()) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        data = null;
      }

      if (response.status === 200 && data) {
        const rawLogs = Array.isArray(data.recent_logs) ? data.recent_logs : [];
        const recentLogs: VoiceAlertLogEntry[] = rawLogs
          .slice(0, 20)
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item) => ({
            id: typeof item.id === "number" ? item.id : undefined,
            createdAt: typeof item.created_at === "number" ? item.created_at : undefined,
            source: typeof item.source === "string" ? item.source : undefined,
            severity: typeof item.severity === "string" ? item.severity : undefined,
            dedupKey: typeof item.dedup_key === "string" ? item.dedup_key : undefined,
            phoneMasked: typeof item.phone_masked === "string" ? item.phone_masked : undefined,
            ttsSummary: typeof item.tts_summary === "string" ? item.tts_summary : undefined,
            status: typeof item.status === "string" ? item.status : undefined,
            reason: typeof item.reason === "string" ? item.reason : undefined,
          }));

        const allowedPhonesMasked = Array.isArray(data.allowed_phones_masked)
          ? data.allowed_phones_masked.filter((p): p is string => typeof p === "string")
          : [];

        return {
          ok: true,
          enabled: cfg.enabled,
          configured: Boolean(data.configured),
          muted: typeof data.muted === "boolean" ? data.muted : undefined,
          dailyUsed: typeof data.daily_used === "number" ? data.daily_used : undefined,
          dailyMax: typeof data.daily_max === "number" ? data.daily_max : undefined,
          dedupSec: typeof data.dedup_sec === "number" ? data.dedup_sec : undefined,
          minIntervalSec:
            typeof data.min_interval_sec === "number" ? data.min_interval_sec : undefined,
          allowedPhonesMasked,
          recentLogs,
          statusCode: 200,
          latencyMs,
        };
      }

      const detail =
        typeof data?.error === "string"
          ? data.error
          : typeof data?.detail === "string"
            ? data.detail
            : undefined;
      return {
        ok: false,
        enabled: cfg.enabled,
        configured: false,
        statusCode: response.status,
        latencyMs,
        error: redactVoiceAlertSecrets(mapHttpErrorMessage(response.status, detail), token),
      };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === "AbortError";
      const rawMsg = isAbort
        ? `查询电话告警状态超时（>${Math.round(this.timeoutMs / 1000)}s），请检查 SSH 隧道状态。`
        : "无法连接电话告警服务，请检查本机 SSH 隧道或远端服务是否已启动。";
      return {
        ok: false,
        enabled: cfg.enabled,
        configured: false,
        error: redactVoiceAlertSecrets(rawMsg, token),
      };
    }
  }
}
