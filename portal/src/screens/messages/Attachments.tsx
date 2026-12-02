/**
 * What a message carries: photos as a grid that opens full size in a new tab,
 * other files as cards with a Download link. Links are short-lived and come
 * with every page of messages; a stale one refreshes on the next poll.
 */
import type { MessageAttachment } from "@niltv/types";
import { formatBytes } from "../../lib/attachments";
import type { DraftAttachment } from "../../lib/outbox";
import { Icon } from "../../ui/Icon";

export function Attachments({ list }: { list: readonly MessageAttachment[] }) {
  const photos = list.filter((a) => a.kind === "image");
  const files = list.filter((a) => a.kind === "file");
  return (
    <div className="msg-atts">
      {photos.length ? (
        <div className={`photos n${Math.min(photos.length, 3)}`}>
          {photos.map((a) =>
            a.url ? (
              <a key={a.id} href={a.url} target="_blank" rel="noopener noreferrer" title={`Open ${a.name}`}>
                <img src={a.url} alt={a.name} loading="lazy" />
              </a>
            ) : (
              <span key={a.id} className="photo-gone">
                {a.name}
              </span>
            ),
          )}
        </div>
      ) : null}
      {files.map((a) => (
        <div key={a.id} className="filecard">
          <span className="att-icon" aria-hidden="true">
            <Icon name="file" />
          </span>
          <span className="att-text">
            <span className="att-name" title={a.name}>
              {a.name}
            </span>
            <span className="att-meta">{formatBytes(a.size)}</span>
          </span>
          {a.url ? (
            <a className="btn sm ghost" href={a.url} download={a.name} aria-label={`Download ${a.name}`}>
              Download
            </a>
          ) : null}
        </div>
      ))}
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
