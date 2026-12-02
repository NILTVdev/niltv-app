/**
 * Photos and files in messages: picking, checking the size limits, the upload
 * straight to storage, and the Markdown buttons over the message box.
 * Photos (JPG, PNG, WebP) up to 25 MB show in the thread; any other file up
 * to 100 MB goes as a download card. No GIF picker for now.
 */
import {
  type AttachmentKind,
  MAX_MESSAGE_ATTACHMENTS,
  MESSAGE_IMAGE_TYPES,
  attachmentKind,
  attachmentLimit,
} from "@niltv/types";
import { api } from "../api";
import { formatBytes } from "./hub";

export { formatBytes };

/** What the Photo button offers. */
export const PHOTO_ACCEPT = MESSAGE_IMAGE_TYPES.join(",");

/** One file in the composer, from pick to sent. */
export interface ComposerAttachment {
  /** local key, before the server id exists */
  key: string;
  name: string;
  size: number;
  kind: AttachmentKind;
  /** a local preview of a photo */
  preview?: string;
  state: "uploading" | "ready" | "failed";
  progress: number;
  id?: string;
  error?: string;
}

/** Why this file cannot go, or undefined when it can. */
export function refuseFile(file: { name: string; size: number; type: string }, already: number): string | undefined {
  if (already >= MAX_MESSAGE_ATTACHMENTS) return `Up to ${MAX_MESSAGE_ATTACHMENTS} attachments per message.`;
  if (file.size === 0) return `${file.name} is empty.`;
  const kind = attachmentKind(file.type);
  const limit = attachmentLimit(kind);
  if (file.size > limit) {
    return kind === "image"
      ? `${file.name} is ${formatBytes(file.size)}. Photos can be up to ${formatBytes(limit)}.`
      : `${file.name} is ${formatBytes(file.size)}. Files can be up to ${formatBytes(limit)}.`;
  }
  return undefined;
}

/** Send can go once nothing is still uploading or failed. */
export const attachmentsReady = (list: readonly ComposerAttachment[]): boolean =>
  list.every((a) => a.state === "ready" && a.id);

function put(url: string, headers: Record<string, string>, file: File, onProgress: (f: number) => void, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const stop = () => xhr.abort();
    signal.addEventListener("abort", stop, { once: true });
    const finish = (fn: () => void) => {
      signal.removeEventListener("abort", stop);
      fn();
    };
    xhr.open("PUT", url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => onProgress(e.lengthComputable ? e.loaded / e.total : 0);
    xhr.onload = () =>
      finish(() => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Upload failed (${xhr.status}).`))));
    xhr.onerror = () => finish(() => reject(new Error("Connection lost. Try the upload again.")));
    xhr.onabort = () => finish(() => reject(new DOMException("Stopped", "AbortError")));
    xhr.send(file);
  });
}

/** Upload one file for this thread; resolves with the id the send names. */
export async function uploadAttachment(
  convId: string,
  file: File,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<string> {
  const start = await api.startAttachment(convId, { name: file.name, size: file.size, type: file.type });
  await put(start.uploadUrl, start.headers, file, onProgress, signal);
  return start.id;
}

/* ── Markdown buttons ─────────────────────────────────────────────────── */

export type Format = "bold" | "italic" | "link" | "list" | "code";

/**
 * Wrap the selection in Markdown, or insert a placeholder when nothing is
 * selected. Returns the new text and what to select afterwards.
 */
export function applyFormat(
  text: string,
  start: number,
  end: number,
  format: Format,
): { text: string; selStart: number; selEnd: number } {
  const picked = text.slice(start, end);
  const wrap = (before: string, after: string, fallback: string) => {
    const inner = picked || fallback;
    const next = text.slice(0, start) + before + inner + after + text.slice(end);
    return { text: next, selStart: start + before.length, selEnd: start + before.length + inner.length };
  };
  switch (format) {
    case "bold":
      return wrap("**", "**", "bold text");
    case "italic":
      return wrap("_", "_", "italic text");
    case "code":
      return picked.includes("\n") ? wrap("```\n", "\n```", "") : wrap("`", "`", "code");
    case "link": {
      const label = picked || "link text";
      const next = `${text.slice(0, start)}[${label}](https://)${text.slice(end)}`;
      // Select the address, ready to paste over.
      const at = start + label.length + 3;
      return { text: next, selStart: at, selEnd: at + "https://".length };
    }
    case "list": {
      const lineStart = text.lastIndexOf("\n", start - 1) + 1;
      const block = text.slice(lineStart, end);
      const listed = block
        .split("\n")
        .map((line) => (line.startsWith("- ") ? line : `- ${line}`))
        .join("\n");
      const next = text.slice(0, lineStart) + listed + text.slice(end);
      const at = lineStart + listed.length;
      return { text: next, selStart: at, selEnd: at };
    }
  }
}
