import type { BeaconState, BeaconStatus } from "../shared/contracts.ts";

export const DEFAULT_BEACON_DEBOUNCE_MS = 200;
export const MAX_BEACON_SUMMARY_CHARS = 32;

export interface BeaconResolveInput {
  pendingApprovalCount: number;
  errorCount: number;
  unreadCount: number;
  runningCount: number;
  updatedAt?: string;
}

function clampNonNegativeInt(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Pure 5-state priority arbiter for Codex Dot Beacon (ADR-009):
 * Strict precedence: needs_approval > error > unread > running > idle.
 * Emits a concise single-line summary (<= 32 chars; empty string when idle).
 */
export function resolveBeaconState(input: BeaconResolveInput): BeaconState {
  const pendingApprovalCount = clampNonNegativeInt(input.pendingApprovalCount);
  const errorCount = clampNonNegativeInt(input.errorCount);
  const unreadCount = clampNonNegativeInt(input.unreadCount);
  const runningCount = clampNonNegativeInt(input.runningCount);

  let status: BeaconStatus = "idle";
  let summary = "";

  if (pendingApprovalCount > 0) {
    status = "needs_approval";
    summary = `${pendingApprovalCount} 项待确认`;
  } else if (errorCount > 0) {
    status = "error";
    summary = `${errorCount} 项任务异常`;
  } else if (unreadCount > 0) {
    status = "unread";
    summary = `${unreadCount} 条新消息`;
  } else if (runningCount > 0) {
    status = "running";
    summary = `正在执行 ${runningCount} 项后台任务`;
  }

  return {
    status,
    summary: summary.slice(0, MAX_BEACON_SUMMARY_CHARS),
    pendingApprovalCount,
    errorCount,
    unreadCount,
    runningCount,
    ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
  };
}

/**
 * Stable signature excluding updatedAt so identical semantic states never trigger redundant broadcasts.
 */
export function computeBeaconSignature(beacon: BeaconState): string {
  return [
    beacon.status,
    beacon.summary,
    beacon.pendingApprovalCount,
    beacon.errorCount,
    beacon.unreadCount,
    beacon.runningCount,
  ].join("|");
}

export function isUrgentBeaconStatus(status: BeaconStatus): boolean {
  return status === "needs_approval" || status === "error";
}

export interface BeaconDebouncerOptions {
  windowMs?: number;
  onEmit: (beacon: BeaconState) => void;
}

/**
 * Lightweight debounce/coalesce controller for sidebar beacon broadcasts:
 * - Urgent states (`needs_approval` / `error`) emit immediately (leading edge, 0ms delay).
 * - High-frequency transitional states (`running` / `unread` / `idle`) coalesce within `windowMs` (~200ms).
 * - Never re-emits when the semantic signature (`status|summary|counts`) has not changed.
 */
export class BeaconBroadcastDebouncer {
  private readonly windowMs: number;
  private readonly onEmit: (beacon: BeaconState) => void;
  private lastEmittedSig: string | null = null;
  private pendingBeacon: BeaconState | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: BeaconDebouncerOptions) {
    this.windowMs = opts.windowMs ?? DEFAULT_BEACON_DEBOUNCE_MS;
    this.onEmit = opts.onEmit;
  }

  schedule(nextBeacon: BeaconState): { emittedImmediately: boolean; skipped: boolean } {
    const sig = computeBeaconSignature(nextBeacon);

    if (isUrgentBeaconStatus(nextBeacon.status)) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.pendingBeacon = null;
      if (sig === this.lastEmittedSig) {
        return { emittedImmediately: false, skipped: true };
      }
      this.lastEmittedSig = sig;
      this.onEmit(nextBeacon);
      return { emittedImmediately: true, skipped: false };
    }

    if (!this.timer && sig === this.lastEmittedSig) {
      return { emittedImmediately: false, skipped: true };
    }

    this.pendingBeacon = nextBeacon;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        const latest = this.pendingBeacon;
        this.pendingBeacon = null;
        if (!latest) return;
        const latestSig = computeBeaconSignature(latest);
        if (latestSig === this.lastEmittedSig) return;
        this.lastEmittedSig = latestSig;
        this.onEmit(latest);
      }, this.windowMs);
      this.timer.unref?.();
    }

    return { emittedImmediately: false, skipped: false };
  }

  getLastEmittedSignature(): string | null {
    return this.lastEmittedSig;
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pendingBeacon = null;
  }
}
