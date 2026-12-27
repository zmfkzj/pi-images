import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, getCapabilities, Image, isKeyRelease, matchesKey, Text, type Component } from "@earendil-works/pi-tui";
import { CellImage, cellPreviewsEnabled } from "./cell-preview.ts";
import { fileLinkUri, linkToFile } from "./file-links.ts";
import { imageInputPath, MAX_REFERENCE_BYTES, sniffImageMime } from "./tool.ts";
import { MARKER_SCHEME, markersActive, markFileImage } from "./terminal-refs.ts";

/** Session entry type that shows the images of a submitted message in the transcript. */
export const PASTED_IMAGES_ENTRY = "pasted-images";
const WIDGET_KEY = "pasted-images";
/** A zero-line widget below the editor: its TUI redraws transcript previews whose cells finished decoding. */
const RENDER_HOOK_KEY = "pasted-images-render";
const MAX_IMAGES = 8;
const MAX_PASTE_LENGTH = 8192;
/** Pi's own Ctrl+V reads the clipboard asynchronously, so the editor is checked again for a while. */
const RESCAN_DELAYS_MS = [0, 100, 400, 1200, 3000];
const IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif)$/i;
/** Files that Pi's clipboard paste and herdr's remote image bridge create. */
const CLIPBOARD_FILE = /[/\\](?:pi-clipboard-[\da-f-]+|herdr-clipboard-images-\d+[/\\][^/\\]+)\.(?:png|jpe?g|webp|gif)$/i;
/** Keyboard-protocol terminals report Cmd+V as super+v; image-only clipboards often paste nothing. */
const PASTE_KEY = "\x16";
const EMPTY_BRACKETED_PASTE = "\x1b[200~\x1b[201~";
const BRACKETED_PASTE = /^\x1b\[200~([\s\S]*)\x1b\[201~$/;

/**
 * Event-bus channel on which an extension that holds a user prompt back before Pi's input chain reaches this one
 * (session-bus's work queue) asks for the images this extension would attach to that prompt. The request ends the
 * paste state of the prompt like a submission; `provide` is called synchronously with the new images only.
 */
export const ATTACHMENTS_CHANNEL = "pi-images:attachments";
export interface AttachmentRequest {
  text: string;
  cwd?: string;
  /** Images the prompt already carries; equal images are not provided again. */
  existing?: readonly ImageContent[];
  provide(images: ImageContent[]): void;
}

export interface PastedImage { path: string; data: string; mimeType: string }

/** Splits pasted text into shell-like words: quotes and backslash escapes, as terminals use for dropped files. */
export function splitPastedWords(text: string): string[] | undefined {
  const words: string[] = [];
  let word = "";
  let quote: string | undefined;
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
    } else if (char === "'" || char === "\"") {
      quote = char;
      started = true;
    } else if (char === "\\" && i + 1 < text.length && !/[\w.]/.test(text[i + 1]!)) {
      word += text[++i];
      started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) return undefined;
  if (started) words.push(word);
  return words;
}

function imageFilePath(cwd: string, word: string): string | undefined {
  let path = imageInputPath(cwd, word);
  if (/^file:\/\//i.test(path)) {
    try { path = fileURLToPath(path); } catch { return undefined; }
  }
  if (path === "~" || path.startsWith("~/")) path = homedir() + path.slice(1);
  if (!IMAGE_EXTENSION.test(path)) return undefined;
  path = isAbsolute(path) ? path : resolve(cwd, path);
  try {
    const stats = statSync(path);
    return stats.isFile() && stats.size > 0 && stats.size <= MAX_REFERENCE_BYTES ? path : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The image files of a paste that consists only of image paths (clipboard bridges and file drops),
 * or undefined for any other paste.
 */
export function pastedImagePaths(cwd: string, content: string): string[] | undefined {
  if (!content.trim() || content.length > MAX_PASTE_LENGTH) return undefined;
  const words = splitPastedWords(content);
  if (!words?.length || words.length > MAX_IMAGES) return undefined;
  const paths: string[] = [];
  for (const word of words) {
    const path = imageFilePath(cwd, word);
    if (!path) return undefined;
    paths.push(path);
  }
  return paths;
}

/** Image paths of `text` that were pasted (`pastes`: pasted text → its paths) or are clipboard files. */
export function imagePathsInText(cwd: string, text: string, pastes: ReadonlyMap<string, string[]>): string[] {
  const found = new Set<string>();
  for (const [pasted, paths] of pastes) if (text.includes(pasted)) for (const path of paths) found.add(path);
  for (const raw of text.split(/\s+/)) {
    // Prose punctuation around a path: "(see /tmp/x.png)?"
    const word = raw.replace(/^[("'`]+/, "").replace(/[)"'`,.;:!?]+$/, "");
    if (!CLIPBOARD_FILE.test(word)) continue;
    const path = imageFilePath(cwd, word);
    if (path) found.add(path);
  }
  return [...found].slice(0, MAX_IMAGES);
}

const imageCache = new Map<string, { key: string; image: PastedImage | undefined }>();

/** Reads a supported image file, or undefined when it is missing, too large or not an image. */
export function readPastedImage(path: string): PastedImage | undefined {
  let key: string;
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > MAX_REFERENCE_BYTES) return undefined;
    key = `${stats.size}:${stats.mtimeMs}`;
  } catch {
    return undefined;
  }
  const cached = imageCache.get(path);
  if (cached?.key === key) return cached.image;
  let image: PastedImage | undefined;
  try {
    const bytes = readFileSync(path);
    const mimeType = sniffImageMime(bytes);
    image = mimeType ? { path, data: bytes.toString("base64"), mimeType } : undefined;
  } catch {
    image = undefined;
  }
  imageCache.delete(path);
  imageCache.set(path, { key, image });
  if (imageCache.size > 16) imageCache.delete(imageCache.keys().next().value!);
  return image;
}

/**
 * A column of image previews; files that are gone are listed by path. Each picture is a native image named by its
 * file (terminal-refs.ts `markFileImage`), so in herdr's web terminal it shows at full resolution and opens in the
 * image viewer on click, as a tool's image does. With `cells`, a picture that gets no marker (no session writes
 * markers, or its path cannot be named) is drawn as text cells (see cell-preview.ts) instead, and
 * `cells.requestRender` redraws once decoded. Where the terminal takes OSC 8 links, the label and the cells link to
 * the image file (file-links.ts).
 */
export function imagesComponent(paths: readonly string[], theme: Theme, maxHeightCells: number,
  cells?: { requestRender: () => void }): Component {
  const container = new Container();
  const links = getCapabilities().hyperlinks;
  for (const path of paths) {
    const image = readPastedImage(path);
    if (!image) {
      container.addChild(new Text(theme.fg("dim", `image unavailable: ${path}`), 1, 0));
      continue;
    }
    const label = `image ${basename(path)}`;
    container.addChild(new Text(theme.fg("dim", links ? linkToFile(label, path) : label), 1, 0));
    const native = () => markFileImage(new Image(image.data, image.mimeType, { fallbackColor: (text) => theme.fg("dim", text) },
      { maxWidthCells: 60, maxHeightCells, filename: basename(path) }), path);
    const link = links ? fileLinkUri(path) : undefined;
    container.addChild(cells
      ? new MarkedOrCells(native(), new CellImage(image, { maxWidthCells: 60, maxHeightCells, requestRender: cells.requestRender, fallback: native, link }))
      : native());
  }
  return container;
}

/** The native image while it carries terminal image markers (herdr's web terminal draws it), else the cells. */
class MarkedOrCells implements Component {
  constructor(private readonly native: Image, private readonly cells: Component) {}

  render(width: number): readonly string[] {
    if (markersActive()) {
      const lines = this.native.render(width);
      if (lines.some((line) => line.includes(`\x1b]8;;${MARKER_SCHEME}:`))) return lines;
    }
    return this.cells.render(width);
  }

  invalidate(): void {
    this.native.invalidate();
    this.cells.invalidate?.();
  }
}

/**
 * Terminal input rewrite: Cmd+V (super+v) and an empty bracketed paste, which terminals send for an
 * image-only clipboard, become Ctrl+V so Pi pastes the clipboard image. Returns undefined otherwise.
 */
export function clipboardPasteKey(data: string): string | undefined {
  if (data === EMPTY_BRACKETED_PASTE) return PASTE_KEY;
  if (!isKeyRelease(data) && matchesKey(data, "super+v")) return PASTE_KEY;
  return undefined;
}

/**
 * Shows pasted images right away above the editor, attaches them to the submitted message so the
 * model sees them without a read call, and keeps them visible in the transcript. Inside a herdr pane
 * (or with PI_IMAGES_CELL_PREVIEWS=1) the previews are drawn as text cells, which herdr's web terminal shows.
 */
export function registerPastedImages(pi: ExtensionAPI, options: { env?: NodeJS.ProcessEnv } = {}): void {
  /** Pasted text → image paths, for the message being written. */
  const pastes = new Map<string, string[]>();
  let ui: ExtensionContext["ui"] | undefined;
  let cwd = process.cwd();
  let unsubscribe: (() => void) | undefined;
  /** Rescans while Pi's clipboard paste may still insert a path; typing does not cancel them. */
  let retries: ReturnType<typeof setTimeout>[] = [];
  let keyScan: ReturnType<typeof setTimeout> | undefined;
  let shown = "";
  /** Images of the submitted message, rendered once Pi has shown that message. */
  let submitted: string[] | undefined;
  let pendingEntry: string[] | undefined;
  let cells = false;
  let renderHook: (() => void) | undefined;

  const showPreview = (paths: string[]) => {
    const key = paths.join("\n");
    if (!ui || key === shown) return;
    shown = key;
    if (!paths.length) ui.setWidget(WIDGET_KEY, undefined);
    else ui.setWidget(WIDGET_KEY, (tui, theme) => imagesComponent(paths, theme, 10,
      cells ? { requestRender: () => tui.requestRender() } : undefined));
  };
  const scan = () => {
    if (!ui) return;
    const text = ui.getEditorText();
    for (const pasted of pastes.keys()) if (!text.includes(pasted)) pastes.delete(pasted);
    showPreview(imagePathsInText(cwd, text, pastes));
  };
  const scheduleRetries = () => {
    for (const timer of retries) clearTimeout(timer);
    retries = RESCAN_DELAYS_MS.map((delay) => setTimeout(scan, delay));
  };
  const scheduleScan = () => {
    clearTimeout(keyScan);
    keyScan = setTimeout(scan, 0);
  };
  const stop = () => {
    unsubscribe?.();
    unsubscribe = undefined;
    for (const timer of retries) clearTimeout(timer);
    retries = [];
    clearTimeout(keyScan);
    keyScan = undefined;
    ui?.setWidget(WIDGET_KEY, undefined);
    if (renderHook) ui?.setWidget(RENDER_HOOK_KEY, undefined);
    renderHook = undefined;
    ui = undefined;
    shown = "";
    pastes.clear();
  };
  const flushEntry = () => {
    if (!pendingEntry) return;
    pi.appendEntry(PASTED_IMAGES_ENTRY, { paths: pendingEntry });
    pendingEntry = undefined;
  };

  pi.registerEntryRenderer<{ paths?: string[] }>(PASTED_IMAGES_ENTRY, (entry, _options, theme) =>
    entry.data?.paths?.length
      ? imagesComponent(entry.data.paths, theme, 15, cells ? { requestRender: () => renderHook?.() } : undefined)
      : undefined);

  pi.on("session_start", (_event, ctx) => {
    stop();
    if (!ctx.hasUI) return;
    ui = ctx.ui;
    cwd = ctx.cwd;
    cells = cellPreviewsEnabled(options.env ?? process.env);
    // Entry renderers get no TUI; a resumed transcript's previews decode after they were first drawn.
    if (cells && ctx.mode === "tui") {
      ctx.ui.setWidget(RENDER_HOOK_KEY, (tui) => {
        renderHook = () => tui.requestRender();
        return { render: () => [], invalidate: () => {} };
      }, { placement: "belowEditor" });
    }
    unsubscribe = ctx.ui.onTerminalInput((data) => {
      const key = clipboardPasteKey(data);
      if (key) {
        scheduleRetries();
        return { data: key };
      }
      const paste = BRACKETED_PASTE.exec(data)?.[1];
      const paths = paste === undefined ? undefined : pastedImagePaths(cwd, paste);
      if (paths) pastes.set(paste!.trim(), paths);
      // Ctrl+V itself also reads the clipboard asynchronously.
      if (paths || matchesKey(data, "ctrl+v")) scheduleRetries();
      else scheduleScan();
      return undefined;
    });
  });
  pi.on("session_shutdown", () => stop());

  /**
   * Shell commands (`!`) and the slash commands Pi expands after input handlers: prompt templates and
   * skills. Extension commands never reach input handlers, and other text that starts with `/`, such
   * as the path of an image pasted into an empty editor, is sent as typed.
   */
  const isCommand = (text: string): boolean => {
    const trimmed = text.trimStart();
    if (trimmed.startsWith("!")) return true;
    const name = /^\/(\S+)/.exec(trimmed)?.[1];
    return name !== undefined && pi.getCommands().some((command) => command.name === name);
  };

  /** Image data → path of images provided through ATTACHMENTS_CHANNEL, for the transcript entry. */
  const provided = new Map<string, string>();
  /** The new images of a submitted prompt (none equal to `existing`); ends the paste state of the prompt. */
  const attach = (dir: string, text: string, existing: readonly ImageContent[]) => {
    const paths = imagePathsInText(dir, text, pastes);
    pastes.clear();
    showPreview([]);
    const seen = new Set(existing.map((image) => image.data));
    const images: ImageContent[] = [];
    const attached: string[] = [];
    for (const path of paths) {
      const image = readPastedImage(path);
      if (!image || seen.has(image.data)) continue;
      seen.add(image.data);
      images.push({ type: "image", data: image.data, mimeType: image.mimeType });
      attached.push(path);
    }
    return { images, paths: attached };
  };

  pi.on("input", (event, ctx) => {
    if (event.source === "extension" || isCommand(event.text)) return { action: "continue" };
    const existing = event.images ?? [];
    const earlier = existing.flatMap((image) => provided.get(image.data) ?? []);
    provided.clear();
    const { images, paths } = attach(ctx.cwd, event.text, existing);
    if (earlier.length || paths.length) submitted = [...earlier, ...paths];
    if (!images.length) return { action: "continue" };
    return { action: "transform", text: event.text, images: [...existing, ...images] };
  });

  pi.events.on(ATTACHMENTS_CHANNEL, (data) => {
    const request = data as Partial<AttachmentRequest> | null;
    if (!request || typeof request.text !== "string" || typeof request.provide !== "function") return;
    if (isCommand(request.text)) { request.provide([]); return; }
    const { images, paths } = attach(typeof request.cwd === "string" ? request.cwd : cwd, request.text,
      Array.isArray(request.existing) ? request.existing : []);
    provided.clear();
    images.forEach((image, i) => provided.set(image.data, paths[i]!));
    request.provide(images);
  });

  // The entry follows the user message: it is persisted at that message's end, so append on the next one.
  pi.on("message_end", (event) => {
    const message = event.message as { role?: string; content?: unknown };
    if (!submitted || message.role !== "user" || !Array.isArray(message.content)) return;
    if (message.content.some((block) => (block as { type?: unknown })?.type === "image")) {
      pendingEntry = submitted;
      submitted = undefined;
    }
  });
  pi.on("message_start", (event) => {
    if ((event.message as { role?: string }).role !== "user") flushEntry();
  });
  pi.on("agent_end", () => flushEntry());
}
