/**
 * The attachment viewer: a lightbox over the portal, like other messaging
 * apps. Photos, video, audio, PDFs and plain text show in place; anything
 * else shows its name and size with Download. Every item has Download and
 * Open in a new tab. Left and right step through the message's attachments,
 * Escape or a click outside closes, and focus stays inside while it is open.
 */
import type { MessageAttachment } from "@niltv/types";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatBytes } from "../../lib/attachments";
import type { PdfHandle } from "../../lib/pdf";
import { Icon } from "../../ui/Icon";

/** Plain text shows up to this much; the rest is a download away. */
export const TEXT_PREVIEW_BYTES = 512 * 1024;

export function Viewer({
  items,
  start,
  onClose,
}: {
  items: readonly MessageAttachment[];
  start: number;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(start);
  const item = items[index]!;
  const many = items.length > 1;
  const dialog = useRef<HTMLDivElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);

  const step = (by: number) => setIndex((i) => (i + by + items.length) % items.length);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeBtn.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
      opener?.focus?.();
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (many && e.key === "ArrowRight" && !isField(e.target)) {
      step(1);
    } else if (many && e.key === "ArrowLeft" && !isField(e.target)) {
      step(-1);
    } else if (e.key === "Tab") {
      // Keep focus inside the viewer.
      const focusable = [...(dialog.current?.querySelectorAll<HTMLElement>("a[href], button, video, audio") ?? [])];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    }
  };

  return createPortal(
    <div
      className="viewer"
      role="dialog"
      aria-modal="true"
      aria-label={`${item.name}${many ? `, ${index + 1} of ${items.length}` : ""}`}
      ref={dialog}
      onKeyDown={onKeyDown}
      onClick={(e) => {
        if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("viewer-stage")) onClose();
      }}
    >
      <div className="viewer-bar">
        <div className="viewer-title">
          <span className="viewer-name" title={item.name}>
            {item.name}
          </span>
          <span className="viewer-meta">
            {formatBytes(item.size)}
            {many ? ` · ${index + 1} of ${items.length}` : ""}
          </span>
        </div>
        <div className="viewer-actions">
          {item.url ? (
            <a className="vbtn" href={item.url} download={item.name} title="Download">
              <Icon name="download" />
              <span>Download</span>
            </a>
          ) : null}
          {item.previewUrl ? (
            <a className="vbtn" href={item.previewUrl} target="_blank" rel="noopener noreferrer" title="Open in a new tab">
              <Icon name="external" />
              <span>Open</span>
            </a>
          ) : null}
          <button type="button" className="vbtn icon" ref={closeBtn} aria-label="Close" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
      </div>
      <div className="viewer-stage">
        <Preview key={item.id} item={item} />
        {many ? (
          <>
            <button type="button" className="viewer-nav prev" aria-label="Previous attachment" onClick={() => step(-1)}>
              <Icon name="back" />
            </button>
            <button type="button" className="viewer-nav next" aria-label="Next attachment" onClick={() => step(1)}>
              <Icon name="back" />
            </button>
          </>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

const isField = (t: EventTarget): boolean => t instanceof HTMLElement && t.matches("video, audio");

function Preview({ item }: { item: MessageAttachment }) {
  const [failed, setFailed] = useState(false);
  const fail = useCallback(() => setFailed(true), []);
  const src = item.previewUrl;
  if (!src || !item.preview || failed) return <NoPreview item={item} failed={failed} />;
  switch (item.preview) {
    case "image":
      return <img className="viewer-media" src={src} alt={item.name} onError={fail} />;
    case "video":
      return <video className="viewer-media" src={src} controls playsInline preload="metadata" onError={fail} />;
    case "audio":
      return (
        <div className="viewer-card">
          <span className="att-icon big" aria-hidden="true">
            <Icon name="audio" />
          </span>
          <p className="viewer-card-name">{item.name}</p>
          <audio src={src} controls preload="metadata" onError={fail} />
        </div>
      );
    case "pdf":
      return <PdfPreview url={src} onFail={fail} />;
    case "text":
      return <TextPreview url={src} onFail={fail} />;
  }
}

function NoPreview({ item, failed }: { item: MessageAttachment; failed: boolean }) {
  return (
    <div className="viewer-card">
      <span className="att-icon big" aria-hidden="true">
        <Icon name="file" />
      </span>
      <p className="viewer-card-name">{item.name}</p>
      <p className="viewer-card-note">
        {formatBytes(item.size)} · {failed ? "This file could not be shown here." : "No preview for this kind of file."}
      </p>
      {item.url ? (
        <a className="btn" href={item.url} download={item.name}>
          Download
        </a>
      ) : null}
    </div>
  );
}

function TextPreview({ url, onFail }: { url: string; onFail: () => void }) {
  const [text, setText] = useState<{ body: string; cut: boolean } | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    fetch(url, { headers: { Range: `bytes=0-${TEXT_PREVIEW_BYTES - 1}` }, signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const total = Number(res.headers.get("Content-Range")?.split("/")[1] ?? NaN);
        const body = new TextDecoder("utf-8").decode(await res.arrayBuffer());
        setText({ body, cut: res.status === 206 && Number.isFinite(total) && total > TEXT_PREVIEW_BYTES });
      })
      .catch((err: unknown) => {
        if (!ctrl.signal.aborted) {
          console.warn("viewer: text preview failed", err);
          onFail();
        }
      });
    return () => ctrl.abort();
  }, [url, onFail]);
  if (!text) return <p className="viewer-loading">Loading…</p>;
  return (
    <div className="viewer-doc viewer-text">
      <pre>{text.body}</pre>
      {text.cut ? <p className="viewer-card-note">Showing the first 512 KB. Download for the rest.</p> : null}
    </div>
  );
}

function PdfPreview({ url, onFail }: { url: string; onFail: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ pages: number; shown: number } | null>(null);
  useEffect(() => {
    let handle: PdfHandle | undefined;
    let stopped = false;
    void (async () => {
      try {
        const { openPdf, PDF_PAGE_LIMIT } = await import("../../lib/pdf");
        handle = await openPdf(url);
        if (stopped) return handle.close();
        const shown = Math.min(handle.pages, PDF_PAGE_LIMIT);
        setState({ pages: handle.pages, shown });
        const width = Math.min(880, (box.current?.clientWidth ?? 800) - 24);
        for (let n = 1; n <= shown && !stopped; n++) {
          const canvas = document.createElement("canvas");
          canvas.setAttribute("aria-label", `Page ${n}`);
          canvas.setAttribute("role", "img");
          box.current?.querySelector(".pdf-pages")?.appendChild(canvas);
          await handle.draw(n, canvas, width);
        }
      } catch (err) {
        if (!stopped) {
          console.warn("viewer: pdf preview failed", err);
          onFail();
        }
      }
    })();
    return () => {
      stopped = true;
      handle?.close();
    };
  }, [url, onFail]);
  return (
    <div className="viewer-doc viewer-pdf" ref={box}>
      {state ? null : <p className="viewer-loading">Loading…</p>}
      <div className="pdf-pages" />
      {state && state.pages > state.shown ? (
        <p className="viewer-card-note">
          Showing {state.shown} of {state.pages} pages. Download for the rest.
        </p>
      ) : null}
    </div>
  );
}
