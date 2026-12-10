import { Platform } from "react-native";
import { MAX_ATTACHED_IMAGES } from "../shared/contracts";

type WebListener = (event: WebEvent) => void;
type WebListenerOpts = boolean | { capture?: boolean };

interface WebEvent {
  preventDefault(): void;
  stopPropagation(): void;
  clipboardData?: WebDataTransfer | null;
  dataTransfer?: WebDataTransfer | null;
  key?: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
}

interface WebFile {
  name?: string;
  type?: string;
  size: number;
}

interface WebDataTransfer {
  items?: ArrayLike<{ kind: string; type: string; getAsFile(): WebFile | null }>;
  files?: ArrayLike<WebFile>;
  types?: ArrayLike<string>;
  dropEffect?: string;
  getData?(format: string): string;
}

interface WebImageElement {
  naturalWidth: number;
  naturalHeight: number;
  width: number;
  height: number;
  src: string;
  onload: (() => void) | null;
  onerror: (() => void) | null;
}

interface WebElement {
  id?: string;
  textContent?: string | null;
  tagName?: string;
  isConnected?: boolean;
  isContentEditable?: boolean;
  type?: string;
  accept?: string;
  multiple?: boolean;
  files?: ArrayLike<WebFile> | null;
  value?: string;
  scrollHeight?: number;
  scrollTop?: number;
  style?: Record<string, string>;
  width?: number;
  height?: number;
  getAttribute?(name: string): string | null;
  setAttribute?(name: string, value: string): void;
  closest?(selector: string): WebElement | null;
  contains?(other: unknown): boolean;
  querySelector?(selector: string): WebElement | null;
  appendChild?(child: WebElement): WebElement;
  remove?(): void;
  click?(): void;
  focus?(): void;
  setSelectionRange?(start: number, end: number): void;
  scrollIntoView?(options?: { behavior?: string; block?: string }): void;
  getBoundingClientRect?(): { width: number; height: number };
  addEventListener?(type: string, listener: WebListener, opts?: WebListenerOpts): void;
  removeEventListener?(type: string, listener: WebListener, opts?: WebListenerOpts): void;
  getContext?(kind: "2d"): {
    drawImage(img: WebImageElement, dx: number, dy: number, dw: number, dh: number): void;
  } | null;
  toDataURL?(type?: string, quality?: number): string;
}

interface WebDocument {
  head?: WebElement | null;
  body?: WebElement | null;
  documentElement?: WebElement | null;
  activeElement?: WebElement | null;
  createElement(tagName: string): WebElement;
  getElementById(id: string): WebElement | null;
  querySelectorAll?(selector: string): ArrayLike<WebElement>;
  addEventListener?(type: string, listener: WebListener, opts?: WebListenerOpts): void;
  removeEventListener?(type: string, listener: WebListener, opts?: WebListenerOpts): void;
}

interface WebFileReader {
  result: string | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(file: WebFile): void;
}

interface WebNavigator {
  platform?: string;
  userAgent?: string;
}

interface WebSpeechRecognitionAlternative {
  transcript?: string;
}

interface WebSpeechRecognitionResult {
  isFinal?: boolean;
  length: number;
  [index: number]: WebSpeechRecognitionAlternative | undefined;
}

interface WebSpeechRecognitionEvent {
  results?: ArrayLike<WebSpeechRecognitionResult>;
}

interface WebSpeechRecognitionErrorEvent {
  error?: string;
}

interface WebSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: WebSpeechRecognitionEvent) => void) | null;
  onerror: ((ev: WebSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type WebSpeechRecognitionCtor = new () => WebSpeechRecognition;

interface WebSelection {
  toString(): string;
}

interface WebWindow {
  addEventListener?(type: string, listener: WebListener, opts?: WebListenerOpts): void;
  removeEventListener?(type: string, listener: WebListener, opts?: WebListenerOpts): void;
  getSelection?(): WebSelection | null;
  SpeechRecognition?: WebSpeechRecognitionCtor;
  webkitSpeechRecognition?: WebSpeechRecognitionCtor;
}

interface WebGlobal {
  document?: WebDocument;
  window?: WebWindow;
  navigator?: WebNavigator;
  FileReader?: new () => WebFileReader;
  Image?: new () => WebImageElement;
  SpeechRecognition?: WebSpeechRecognitionCtor;
  webkitSpeechRecognition?: WebSpeechRecognitionCtor;
}

export interface PastedImageItem {
  id: string;
  data: string;
  mimeType: string;
  previewUri: string;
  name?: string;
  sizeBytes?: number;
}

export type ImageInputErrorReason = "too_large" | "read_failed" | "unsupported";

export interface MountImagePasteOptions {
  container: unknown;
  captureWindowPaste?: boolean;
  onImages: (images: PastedImageItem[]) => void;
  onError?: (reason: ImageInputErrorReason) => void;
  onDragActiveChange?: (active: boolean) => void;
}

type ImageFileEntry = { file: WebFile; mimeType: string };

const COMPOSER_STYLE_ELEMENT_ID = "paseo-bot-composer-focus-reset-style";
const COMPOSER_INPUT_ATTR = "data-paseo-bot-composer-input";
const COMPOSER_SHELL_ATTR = "data-paseo-bot-composer-shell";

const MAX_RAW_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_ENCODED_BASE64_CHARS = 11 * 1024 * 1024;
const COMPRESS_TRIGGER_BYTES = 2 * 1024 * 1024;
const MAX_COMPRESSED_DIMENSION = 2048;

const IMAGE_EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

const NON_TEXT_INPUT_TYPES = new Set(["button", "submit", "checkbox", "radio"]);
const handledPasteEvents = new WeakSet<object>();
let pastedImageSeq = 0;

function getWebGlobal(): WebGlobal | null {
  if (Platform.OS !== "web") return null;
  const g = globalThis as unknown as WebGlobal;
  return g.document && typeof g.document.querySelectorAll === "function" ? g : null;
}

function resolveDomElement(candidate: unknown): WebElement | null {
  if (!candidate || typeof candidate !== "object") return null;
  const el = candidate as WebElement;
  return typeof el.addEventListener === "function" ? el : null;
}

function resolveComposerTextarea(
  inputCandidate: unknown,
  shellCandidate?: unknown,
): WebElement | null {
  const fromInput = resolveDomElement(inputCandidate);
  if (fromInput) {
    if ((fromInput.tagName || "").toUpperCase() === "TEXTAREA") return fromInput;
    const nested = fromInput.querySelector?.("textarea");
    if (nested) return nested;
  }
  return resolveDomElement(shellCandidate)?.querySelector?.("textarea") ?? null;
}

export function isWebImageInputSupported(): boolean {
  const g = getWebGlobal();
  return Boolean(g?.document && typeof g.FileReader === "function");
}

export function isMacWebPlatform(): boolean {
  const g = getWebGlobal();
  const hint = `${g?.navigator?.platform ?? ""} ${g?.navigator?.userAgent ?? ""}`;
  return /mac|iphone|ipad/i.test(hint);
}

/**
 * Focuses the Web composer `<textarea>` and moves the caret to the end.
 * Safe no-op on native platforms.
 */
export function focusWebComposerInput(
  inputCandidate: unknown,
  shellCandidate?: unknown,
): boolean {
  if (Platform.OS !== "web") return false;
  const textarea = resolveComposerTextarea(inputCandidate, shellCandidate);
  if (!textarea || typeof textarea.focus !== "function") return false;
  textarea.focus();
  const len = textarea.value?.length ?? 0;
  if (len > 0 && typeof textarea.setSelectionRange === "function") {
    try {
      textarea.setSelectionRange(len, len);
    } catch {
      // Ignore selection range errors on unsupported inputs
    }
  }
  return true;
}

/**
 * Smoothly scrolls an element with the given DOM id into view on Web.
 * Returns true if found.
 */
export function scrollWebElementIntoView(elementId: string): boolean {
  const doc = getWebGlobal()?.document;
  if (!doc) return false;
  const el = doc.getElementById(elementId);
  if (!el || typeof el.scrollIntoView !== "function") return false;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  return true;
}

/**
 * Registers the global shortcut Cmd+Shift+B (macOS) / Ctrl+Shift+B (other) on Web/Electron.
 * Safe no-op on native platforms.
 */
export function mountGlobalBotShortcut(onTrigger: () => void): () => void {
  const g = getWebGlobal();
  const target = g?.window ?? g?.document;
  if (!g || !target?.addEventListener) return () => {};
  const mac = isMacWebPlatform();

  const onKeyDown: WebListener = (ev) => {
    if (ev.isComposing || ev.altKey || !ev.shiftKey) return;
    const keyMatch = (ev.key || "").toLowerCase() === "b" || ev.code === "KeyB";
    if (!keyMatch) return;
    const modMatch = mac ? Boolean(ev.metaKey && !ev.ctrlKey) : Boolean(ev.ctrlKey && !ev.metaKey);
    if (!modMatch) return;
    ev.preventDefault();
    ev.stopPropagation();
    onTrigger();
  };

  target.addEventListener("keydown", onKeyDown, true);
  return () => {
    target.removeEventListener?.("keydown", onKeyDown, true);
  };
}

/**
 * Returns true if the user currently has non-empty text highlighted on Web.
 */
export function hasWebTextSelection(): boolean {
  const g = getWebGlobal();
  if (!g) return false;
  const text = g.window?.getSelection?.()?.toString() ?? "";
  return text.trim().length > 0;
}

/**
 * Listens for Escape keydown on Web while a transient overlay/menu is open.
 */
export function mountWebEscapeListener(onEscape: () => void): () => void {
  const g = getWebGlobal();
  const target = g?.window ?? g?.document;
  if (!g || !target?.addEventListener) return () => {};
  const onKeyDown: WebListener = (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      onEscape();
    }
  };
  target.addEventListener("keydown", onKeyDown, true);
  return () => {
    target.removeEventListener?.("keydown", onKeyDown, true);
  };
}

function getSpeechRecognitionCtor(): WebSpeechRecognitionCtor | null {
  const g = getWebGlobal();
  if (!g) return null;
  return (
    g.SpeechRecognition ??
    g.webkitSpeechRecognition ??
    g.window?.SpeechRecognition ??
    g.window?.webkitSpeechRecognition ??
    null
  );
}

export function isWebSpeechRecognitionSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export type SpeechDictationError =
  | "not_supported"
  | "permission_denied"
  | "no_mic"
  | "no_speech"
  | "failed";

export interface SpeechDictationHandle {
  stop(): void;
  abort(): void;
}

export interface StartSpeechDictationOptions {
  lang: string;
  onTranscript: (finalText: string, interimText: string) => void;
  onEnd: () => void;
  onError: (reason: SpeechDictationError) => void;
}

/**
 * Starts real-time Web Speech API dictation on supported desktop/web browsers.
 * Returns null on native platforms or unsupported browsers.
 */
export function startWebSpeechDictation(
  options: StartSpeechDictationOptions,
): SpeechDictationHandle | null {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) {
    options.onError("not_supported");
    return null;
  }

  let recognition: WebSpeechRecognition;
  try {
    recognition = new Ctor();
  } catch {
    options.onError("not_supported");
    return null;
  }

  let ended = false;
  let aborted = false;
  const notifyEnd = () => {
    if (ended) return;
    ended = true;
    options.onEnd();
  };

  recognition.lang = options.lang;
  recognition.continuous = true;
  recognition.interimResults = true;

  recognition.onresult = (ev) => {
    if (aborted || !ev.results) return;
    let finalText = "";
    let interimText = "";
    for (let i = 0; i < ev.results.length; i += 1) {
      const res = ev.results[i];
      const alt = res?.[0]?.transcript ?? "";
      if (!alt) continue;
      if (res.isFinal) {
        finalText += alt;
      } else {
        interimText += alt;
      }
    }
    options.onTranscript(finalText, interimText);
  };

  recognition.onerror = (ev) => {
    if (aborted) return;
    const code = (ev.error || "").toLowerCase();
    if (code === "aborted") return;
    if (code === "not-allowed" || code === "service-not-allowed") {
      options.onError("permission_denied");
    } else if (code === "audio-capture") {
      options.onError("no_mic");
    } else if (code === "no-speech") {
      options.onError("no_speech");
    } else {
      options.onError("failed");
    }
  };

  recognition.onend = () => {
    notifyEnd();
  };

  try {
    recognition.start();
  } catch {
    options.onError("failed");
    notifyEnd();
    return null;
  }

  return {
    stop() {
      try {
        recognition.stop();
      } catch {
        notifyEnd();
      }
    },
    abort() {
      aborted = true;
      try {
        recognition.abort();
      } catch {
        // Ignore abort errors during cleanup
      }
      notifyEnd();
    },
  };
}

/**
 * Injects a one-time reset stylesheet on Web so browser/host global `:focus` /
 * `:focus-visible` rules never draw a rectangular focus outline inside the rounded composer pill.
 */
export function ensureComposerFocusResetStyle(): void {
  const doc = getWebGlobal()?.document;
  if (!doc || doc.getElementById(COMPOSER_STYLE_ELEMENT_ID)) return;
  const container = doc.head ?? doc.documentElement;
  if (!container?.appendChild) return;
  const styleEl = doc.createElement("style");
  styleEl.id = COMPOSER_STYLE_ELEMENT_ID;
  const states = ["", ":focus", ":focus-visible", ":active"];
  const selectors = [
    ...states.map((s) => `[${COMPOSER_INPUT_ATTR}="1"]${s}`),
    ...states.map((s) => `[${COMPOSER_SHELL_ATTR}="1"] textarea${s}`),
  ];
  styleEl.textContent = `${selectors.join(",\n")} {\n  outline: none !important;\n  outline-width: 0 !important;\n  outline-style: none !important;\n  box-shadow: none !important;\n  border: none !important;\n  background: transparent !important;\n  resize: none !important;\n  margin: 0 !important;\n  box-sizing: border-box !important;\n}`;
  container.appendChild(styleEl);
}

/**
 * Marks the Web composer shell and underlying `<textarea>` with focus-reset attributes.
 * Safe no-op on native platforms.
 */
export function prepareWebComposerInput(
  inputCandidate: unknown,
  shellCandidate?: unknown,
): void {
  if (Platform.OS !== "web") return;
  ensureComposerFocusResetStyle();
  const shellEl = resolveDomElement(shellCandidate);
  if (shellEl && shellEl.getAttribute?.(COMPOSER_SHELL_ATTR) !== "1") {
    shellEl.setAttribute?.(COMPOSER_SHELL_ATTR, "1");
  }
  const textarea = resolveComposerTextarea(inputCandidate, shellCandidate);
  if (!textarea) return;
  if (textarea.getAttribute?.(COMPOSER_INPUT_ATTR) !== "1") {
    textarea.setAttribute?.(COMPOSER_INPUT_ATTR, "1");
  }
  if (textarea.getAttribute?.("rows") !== "2") {
    textarea.setAttribute?.("rows", "2");
  }
  if (textarea.style) {
    Object.assign(textarea.style, {
      outline: "none",
      boxShadow: "none",
      border: "none",
      background: "transparent",
      resize: "none",
    });
  }
}

/**
 * Measures true intrinsic `<textarea>` height on Web without positive-feedback loops
 * by collapsing `style.height` to `"0px"` before reading `scrollHeight` and clamping
 * to `[minHeight, maxHeight]`.
 */
export function syncWebTextareaHeight(
  inputCandidate: unknown,
  minHeight: number,
  maxHeight: number,
  shellCandidate?: unknown,
  textHint?: string,
): number {
  if (Platform.OS !== "web") return minHeight;
  prepareWebComposerInput(inputCandidate, shellCandidate);
  const textarea = resolveComposerTextarea(inputCandidate, shellCandidate);
  if (!textarea) return minHeight;

  const currentText = typeof textHint === "string" ? textHint : (textarea.value ?? "");
  if (currentText.length === 0) {
    if (textarea.style) {
      textarea.style.minHeight = `${minHeight}px`;
      textarea.style.height = `${minHeight}px`;
      textarea.style.overflowY = "hidden";
    }
    return minHeight;
  }

  const prevScrollTop = textarea.scrollTop;
  const prevMinHeight = textarea.style?.minHeight ?? "";
  if (textarea.style) {
    textarea.style.overflowY = "hidden";
    textarea.style.minHeight = "0px";
    textarea.style.height = "0px";
  }
  const rawScrollH =
    typeof textarea.scrollHeight === "number" && textarea.scrollHeight > 0
      ? textarea.scrollHeight
      : minHeight;
  const nextHeight = Math.max(minHeight, Math.min(maxHeight, Math.ceil(rawScrollH)));
  const shouldScroll = rawScrollH > maxHeight + 1;

  if (textarea.style) {
    textarea.style.minHeight = prevMinHeight || `${minHeight}px`;
    textarea.style.height = `${nextHeight}px`;
    textarea.style.overflowY = shouldScroll ? "auto" : "hidden";
  }
  if (shouldScroll && typeof prevScrollTop === "number" && prevScrollTop > 0) {
    textarea.scrollTop = prevScrollTop;
  }
  return nextHeight;
}

function inferImageMimeType(file: WebFile, hintType?: string): string | null {
  const direct = (file.type || hintType || "").trim().toLowerCase();
  if (direct.startsWith("image/")) return direct;
  const name = (file.name || "").trim().toLowerCase();
  const dotIdx = name.lastIndexOf(".");
  return dotIdx !== -1 ? (IMAGE_EXT_TO_MIME[name.slice(dotIdx)] ?? null) : null;
}

function collectImageEntriesFromFiles(
  files: ArrayLike<WebFile> | null | undefined,
  onUnsupported?: () => void,
): ImageFileEntry[] {
  if (!files?.length) return [];
  const entries: ImageFileEntry[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (!file) continue;
    const mimeType = inferImageMimeType(file);
    if (mimeType) entries.push({ file, mimeType });
    else onUnsupported?.();
  }
  return entries;
}

function extractImageFilesFromTransfer(
  transfer: WebDataTransfer | null | undefined,
): ImageFileEntry[] {
  if (!transfer) return [];
  const results: ImageFileEntry[] = [];
  if (transfer.items?.length) {
    for (let i = 0; i < transfer.items.length; i += 1) {
      const item = transfer.items[i];
      if (!item || item.kind !== "file") continue;
      const file = item.getAsFile();
      const mimeType = file ? inferImageMimeType(file, item.type) : null;
      if (file && mimeType) results.push({ file, mimeType });
    }
  }
  return results.length > 0 ? results : collectImageEntriesFromFiles(transfer.files);
}

function hasFileTransferType(transfer: WebDataTransfer | null | undefined): boolean {
  if (!transfer) return false;
  if (transfer.files?.length) return true;
  if (transfer.types && Array.from(transfer.types).includes("Files")) return true;
  return Boolean(transfer.items && Array.from(transfer.items).some((it) => it?.kind === "file"));
}

function isPlainTextOnlyFilenames(
  plainText: string,
  files: readonly ImageFileEntry[],
): boolean {
  const trimmed = plainText.trim();
  if (!trimmed) return true;
  const fileNames = new Set(
    files.map((e) => (e.file.name || "").trim().toLowerCase()).filter(Boolean),
  );
  if (fileNames.size === 0) return false;
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
  return lines.length === 0 || lines.every((line) => fileNames.has(line));
}

function parseDataUrl(
  dataUrl: string,
  fallbackMime: string,
): { data: string; mimeType: string; previewUri: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl);
  if (!match) return null;
  const parsedMime = match[1].trim().toLowerCase();
  const mimeType = parsedMime.startsWith("image/") ? parsedMime : fallbackMime;
  const data = match[2].replace(/\s+/g, "");
  return data ? { data, mimeType, previewUri: `data:${mimeType};base64,${data}` } : null;
}

function readFileAsDataUrl(g: WebGlobal, file: WebFile): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!g.FileReader) return reject(new Error("FileReader unavailable"));
    const reader = new g.FileReader();
    reader.onload = () =>
      typeof reader.result === "string"
        ? resolve(reader.result)
        : reject(new Error("Empty FileReader result"));
    reader.onerror = () => reject(new Error("Failed to read image file"));
    reader.readAsDataURL(file);
  });
}

async function maybeCompressDataUrl(
  g: WebGlobal,
  dataUrl: string,
  mimeType: string,
  originalSizeBytes: number,
): Promise<string> {
  if (
    mimeType === "image/gif" ||
    mimeType === "image/svg+xml" ||
    originalSizeBytes <= COMPRESS_TRIGGER_BYTES ||
    !g.document ||
    typeof g.Image !== "function"
  ) {
    return dataUrl;
  }

  try {
    const img = await new Promise<WebImageElement>((resolve, reject) => {
      const el = new g.Image!();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image decode failed"));
      el.src = dataUrl;
    });
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) return dataUrl;

    const scale = Math.min(1, MAX_COMPRESSED_DIMENSION / Math.max(srcW, srcH));
    const targetW = Math.max(1, Math.round(srcW * scale));
    const targetH = Math.max(1, Math.round(srcH * scale));
    const canvas = g.document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext?.("2d");
    if (!ctx || typeof canvas.toDataURL !== "function") return dataUrl;

    ctx.drawImage(img, 0, 0, targetW, targetH);
    for (const targetMime of ["image/jpeg", "image/webp"] as const) {
      const compressed = canvas.toDataURL(targetMime, 0.88);
      if (compressed && compressed.length < dataUrl.length) return compressed;
    }
    return dataUrl;
  } catch {
    return dataUrl;
  }
}

async function convertFilesToPastedImages(
  g: WebGlobal,
  entries: readonly ImageFileEntry[],
  onError?: (reason: ImageInputErrorReason) => void,
): Promise<PastedImageItem[]> {
  const items: PastedImageItem[] = [];
  for (const { file, mimeType } of entries.slice(0, MAX_ATTACHED_IMAGES)) {
    if (file.size > MAX_RAW_IMAGE_BYTES) {
      onError?.("too_large");
      continue;
    }
    try {
      const rawDataUrl = await readFileAsDataUrl(g, file);
      const optimizedUrl = await maybeCompressDataUrl(g, rawDataUrl, mimeType, file.size);
      const parsed = parseDataUrl(optimizedUrl, mimeType);
      if (!parsed) {
        onError?.("read_failed");
        continue;
      }
      if (parsed.data.length > MAX_ENCODED_BASE64_CHARS) {
        onError?.("too_large");
        continue;
      }
      pastedImageSeq += 1;
      items.push({
        id: `img_${Date.now().toString(36)}_${pastedImageSeq}`,
        data: parsed.data,
        mimeType: parsed.mimeType,
        previewUri: parsed.previewUri,
        name: file.name ? file.name.slice(0, 120) : undefined,
        sizeBytes: Math.round((parsed.data.length * 3) / 4),
      });
    } catch {
      onError?.("read_failed");
    }
  }
  return items;
}

function isEditableElement(el: WebElement | null | undefined): boolean {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    return !NON_TEXT_INPUT_TYPES.has((el.getAttribute?.("type") || el.type || "text").toLowerCase());
  }
  const role = (el.getAttribute?.("role") || "").toLowerCase();
  return role === "textbox" || role === "combobox" || role === "searchbox";
}

function isElementVisible(el: WebElement): boolean {
  if (el.isConnected === false) return false;
  const rect = el.getBoundingClientRect?.();
  return !rect || (rect.width > 0 && rect.height > 0);
}

/**
 * Mounts web/Electron clipboard paste + drag-and-drop image listeners onto a React Native View container.
 * Safe no-op on iOS/Android native platforms.
 */
export function mountWebImagePasteTarget(options: MountImagePasteOptions): () => void {
  const g = getWebGlobal();
  const doc = g?.document;
  const el = resolveDomElement(options.container);
  if (!g || !doc || !el) return () => {};

  let disposed = false;
  let dragDepth = 0;

  const setDragActive = (active: boolean) => {
    if (!disposed) options.onDragActiveChange?.(active);
  };

  const emitEntries = (entries: readonly ImageFileEntry[]) => {
    void convertFilesToPastedImages(g, entries, options.onError).then((images) => {
      if (!disposed && images.length > 0) options.onImages(images);
    });
  };

  const handlePaste = (ev: WebEvent, isDocumentFallback: boolean) => {
    if (disposed || handledPasteEvents.has(ev)) return;
    if (isDocumentFallback) {
      if (!isElementVisible(el)) return;
      const activeEl = doc.activeElement;
      if (!activeEl || !el.contains?.(activeEl)) {
        if (isEditableElement(activeEl)) return;
        const activeModal = activeEl?.closest?.('[role="dialog"], [aria-modal="true"]');
        const selfModal = el.closest?.('[role="dialog"], [aria-modal="true"]');
        if (activeModal && activeModal !== selfModal) return;
      }
    }

    const entries = extractImageFilesFromTransfer(ev.clipboardData);
    if (entries.length === 0) return;

    handledPasteEvents.add(ev);
    const plainText = ev.clipboardData?.getData?.("text/plain") ?? "";
    if (isPlainTextOnlyFilenames(plainText, entries)) ev.preventDefault();
    emitEntries(entries);
  };

  const elementListeners: Array<[string, WebListener, WebListenerOpts?]> = [
    ["paste", (ev) => handlePaste(ev, false), true],
    [
      "dragenter",
      (ev) => {
        if (!hasFileTransferType(ev.dataTransfer)) return;
        ev.preventDefault();
        dragDepth += 1;
        if (dragDepth === 1) setDragActive(true);
      },
    ],
    [
      "dragover",
      (ev) => {
        if (!hasFileTransferType(ev.dataTransfer)) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
      },
    ],
    [
      "dragleave",
      (ev) => {
        if (!hasFileTransferType(ev.dataTransfer) && dragDepth === 0) return;
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) setDragActive(false);
      },
    ],
    [
      "drop",
      (ev) => {
        const hasFiles = hasFileTransferType(ev.dataTransfer);
        dragDepth = 0;
        setDragActive(false);
        if (!hasFiles) return;
        ev.preventDefault();
        ev.stopPropagation();
        const entries = extractImageFilesFromTransfer(ev.dataTransfer);
        if (entries.length === 0) {
          options.onError?.("unsupported");
          return;
        }
        emitEntries(entries);
      },
    ],
  ];

  const onDocumentPaste: WebListener = (ev) => handlePaste(ev, true);
  for (const [type, fn, opts] of elementListeners) el.addEventListener?.(type, fn, opts);
  if (options.captureWindowPaste) doc.addEventListener?.("paste", onDocumentPaste, false);

  return () => {
    disposed = true;
    dragDepth = 0;
    for (const [type, fn, opts] of elementListeners) el.removeEventListener?.(type, fn, opts);
    if (options.captureWindowPaste) doc.removeEventListener?.("paste", onDocumentPaste, false);
  };
}

/**
 * Opens the native web/Electron file picker for selecting one or more images.
 * Returns an empty list on mobile/native platforms.
 */
export function pickWebImages(
  onError?: (reason: ImageInputErrorReason) => void,
): Promise<PastedImageItem[]> {
  const g = getWebGlobal();
  const doc = g?.document;
  const host = doc?.body ?? doc?.documentElement;
  if (!g || !doc || typeof g.FileReader !== "function" || !host?.appendChild) {
    return Promise.resolve([]);
  }

  return new Promise((resolve) => {
    const input = doc.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.multiple = true;
    if (input.style) {
      Object.assign(input.style, {
        position: "fixed",
        left: "-9999px",
        top: "-9999px",
        opacity: "0",
        pointerEvents: "none",
      });
    }

    let settled = false;
    const finish = (images: PastedImageItem[]) => {
      if (settled) return;
      settled = true;
      input.remove?.();
      resolve(images);
    };

    input.addEventListener?.("change", () => {
      const entries = collectImageEntriesFromFiles(input.files, () => onError?.("unsupported"));
      if (entries.length === 0) return finish([]);
      void convertFilesToPastedImages(g, entries, onError).then(finish, () => finish([]));
    });
    input.addEventListener?.("cancel", () => finish([]));
    host.appendChild?.(input);
    input.click?.();
  });
}
