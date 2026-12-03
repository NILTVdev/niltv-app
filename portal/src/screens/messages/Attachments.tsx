/**
 * What a message carries: photos as a grid, other files as cards. A click on
 * either opens the viewer over the thread (see Viewer.tsx), never a new tab.
 * File cards keep a Download button of their own. Links are short-lived and
 * come with every page of messages; a stale one refreshes on the next poll.
 */
import type { MessageAttachment, PreviewKind } from "@niltv/types";
import { useState } from "react";
import { formatBytes } from "../../lib/attachments";
import type { DraftAttachment } from "../../lib/outbox";
import { Icon } from "../../ui/Icon";
import { Viewer } from "./Viewer";

const FILE_ICON: Record<PreviewKind, "photo" | "video" | "audio" | "file"> = {
  image: "photo",
  video: "video",
  audio: "audio",
  pdf: "file",
  text: "file",
};

const OPEN_LABEL: Record<PreviewKind, string> = {
  image: "View",
  video: "Play",
  audio: "Play",
  pdf: "View",
  text: "View",
};

export function Attachments({ list }: { list: readonly MessageAttachment[] }) {
  const photos = list.filter((a) => a.kind === "image");
  const files = list.filter((a) => a.kind === "file");
  // The viewer steps through them in the order they show: photos, then files.
  const ordered = [...photos, ...files];
  const [open, setOpen] = useState<number | null>(null);

  return (
    <div className="msg-atts">
      {photos.length ? (
        <div className={`photos n${Math.min(photos.length, 3)}`}>
          {photos.map((a, i) => {
            const src = a.previewUrl ?? a.url;
            return src ? (
              <button key={a.id} type="button" className="photo" aria-label={`View ${a.name}`} onClick={() => setOpen(i)}>
                <img src={src} alt={a.name} loading="lazy" />
              </button>
            ) : (
              <span key={a.id} className="photo-gone">
                {a.name}
              </span>
            );
          })}
        </div>
      ) : null}
      {files.map((a, i) => (
        <div key={a.id} className="filecard">
          <button
            type="button"
            className="filecard-open"
            aria-label={`${a.preview ? OPEN_LABEL[a.preview] : "Details for"} ${a.name}`}
            disabled={!a.url}
            onClick={() => setOpen(photos.length + i)}
          >
            <span className="att-icon" aria-hidden="true">
              <Icon name={a.preview ? FILE_ICON[a.preview] : "file"} />
            </span>
            <span className="att-text">
              <span className="att-name" title={a.name}>
                {a.name}
              </span>
              <span className="att-meta">
                {formatBytes(a.size)}
                {a.preview ? ` · ${OPEN_LABEL[a.preview]}` : ""}
              </span>
            </span>
          </button>
          {a.url ? (
            <a className="btn sm ghost" href={a.url} download={a.name} aria-label={`Download ${a.name}`}>
              Download
            </a>
          ) : null}
        </div>
      ))}
      {open !== null ? <Viewer items={ordered} start={open} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}

/** A message still sending: names and sizes only. */
export function PendingAttachments({ list }: { list: readonly DraftAttachment[] }) {
  return (
    <div className="msg-atts">
      {list.map((a) => (
        <div key={a.id} className="filecard">
          <span className="att-icon" aria-hidden="true">
            <Icon name={a.kind === "image" ? "photo" : "file"} />
          </span>
          <span className="att-text">
            <span className="att-name">{a.name}</span>
            <span className="att-meta">{formatBytes(a.size)}</span>
          </span>
        </div>
      ))}
    </div>
  );
}
