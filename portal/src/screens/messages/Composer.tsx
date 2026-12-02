/**
 * The message box under a thread. Enter sends, Shift+Enter adds a line.
 * In groups and channels, "@" at the start of a word opens the people list
 * (GET .../people?q= about 200 ms after the last key): up and down move,
 * Enter picks, Escape closes, and a click works too. Staff in Announcements
 * also get the Important box.
 *
 * Messages are Markdown. The buttons over the box wrap the selection (bold,
 * italic, link, list, code); Attach and Photo add files, and so do paste and
 * drop. Each file uploads as soon as it is picked, and Send waits for them.
 */
import { type PortalPerson, attachmentKind } from "@niltv/types";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { api, errorText } from "../../api";
import {
  type ComposerAttachment,
  type Format,
  PHOTO_ACCEPT,
  applyFormat,
  attachmentsReady,
  formatBytes,
  refuseFile,
  uploadAttachment,
} from "../../lib/attachments";
import { campusName, plural, ROLE_LABELS } from "../../lib/format";
import { insertMention, type Mention, mentionAt, mentionsIn } from "../../lib/mentions";
import { draftFor, saveDraft } from "../../lib/outbox";
import { qk } from "../../queries";
import { Avatar, Check } from "../../ui/bits";
import { Icon } from "../../ui/Icon";
import { useMe } from "../../ui/me";
import type { Draft } from "./useThread";

const MAX_BODY = 4000;
const SEARCH_DELAY_MS = 200;

function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

const personLine = (p: PortalPerson): string =>
  [ROLE_LABELS[p.role], p.role === "athlete" ? campusName(p.campus) : "", p.role === "athlete" ? p.sport : ""]
    .filter(Boolean)
    .join(" · ");

export function Composer({
  convId,
  placeholder,
  hint,
  lockedNote,
  mentions,
  importantBox,
  top,
  onSend,
}: {
  convId: string;
  placeholder: string;
  hint?: string;
  /** set: the composer is disabled and this says why */
  lockedNote?: string;
  /** groups and channels: "@" opens the people list */
  mentions: boolean;
  /** staff in Announcements: "Important: email everyone now" */
  importantBox: boolean;
  /** a card above the box (the notification prompt) */
  top?: ReactNode;
  onSend: (draft: Draft) => void;
}) {
  const { member, notifications } = useMe();
  // Text typed here before leaving the thread comes back on return.
  const [saved] = useState(() => draftFor(convId));
  const [text, setText] = useState(saved?.text ?? "");
  const [caret, setCaret] = useState(saved?.text.length ?? 0);
  const [focused, setFocused] = useState(false);
  const [picked, setPicked] = useState<Mention[]>(saved?.picked ?? []);
  /** the "@" (by position) whose list was closed by Escape or a pick; a new "@" opens again */
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [important, setImportant] = useState(saved?.important ?? false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const nextCaret = useRef<number | null>(null);
  const blurTimer = useRef<number | undefined>(undefined);
  const listId = useId();
  const [files, setFiles] = useState<ComposerAttachment[]>([]);
  const [fileNote, setFileNote] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const uploads = useRef(new Map<string, AbortController>());
  const sources = useRef(new Map<string, File>());
  const photoInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const body = text.trim();
  const tooLong = body.length > MAX_BODY;
  const locked = lockedNote !== undefined;
  const ready = attachmentsReady(files);
  const canSend = !locked && !tooLong && (body.length > 0 || files.length > 0) && ready;
  /** The only line under the box: why the box is locked, or what is holding Send. */
  const warning = locked
    ? lockedNote
    : tooLong
      ? `Too long by ${body.length - MAX_BODY} characters.`
      : files.length && !ready
        ? "Send waits for uploads to finish."
        : "";

  const trigger = mentions && !locked ? mentionAt(text, caret) : null;
  const listOpen = trigger !== null && trigger.start !== dismissed && focused;
  const q = useDebounced(trigger && listOpen ? trigger.query.trim() : "", SEARCH_DELAY_MS);
  const found = useQuery({
    queryKey: qk.people(convId, q),
    queryFn: () => api.people(convId, q),
    enabled: listOpen,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const people = listOpen ? (found.data?.people ?? []).filter((p) => p.sub !== member.sub).slice(0, 5) : [];
  const activeIndex = Math.min(active, Math.max(0, people.length - 1));
  const showList = people.length > 0;
  const noMatch = listOpen && !showList && q !== "" && found.data !== undefined && !found.isFetching;

  useEffect(() => {
    setActive(0);
  }, [q]);

  useEffect(() => () => window.clearTimeout(blurTimer.current), []);

  // Leaving the thread stops any upload still going.
  useEffect(() => {
    const running = uploads.current;
    return () => {
      for (const c of running.values()) c.abort();
      running.clear();
    };
  }, []);

  const patchFile = (key: string, change: Partial<ComposerAttachment>) =>
    setFiles((list) => list.map((f) => (f.key === key ? { ...f, ...change } : f)));

  const startUpload = (key: string, file: File) => {
    const controller = new AbortController();
    uploads.current.set(key, controller);
    patchFile(key, { state: "uploading", progress: 0, error: undefined });
    uploadAttachment(convId, file, (progress) => patchFile(key, { progress }), controller.signal)
      .then((id) => patchFile(key, { state: "ready", progress: 1, id }))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        patchFile(key, { state: "failed", error: errorText(err) });
      })
      .finally(() => uploads.current.delete(key));
  };

  /** Files picked, pasted or dropped. */
  const addFiles = (picked: readonly File[]) => {
    if (locked || picked.length === 0) return;
    const refusals: string[] = [];
    let count = files.length;
    const added: ComposerAttachment[] = [];
    for (const file of picked) {
      const refusal = refuseFile(file, count);
      if (refusal) {
        refusals.push(refusal);
        continue;
      }
      count++;
      const kind = attachmentKind(file.type);
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      sources.current.set(key, file);
      added.push({
        key,
        name: file.name,
        size: file.size,
        kind,
        ...(kind === "image" ? { preview: URL.createObjectURL(file) } : {}),
        state: "uploading",
        progress: 0,
      });
    }
    setFileNote(refusals.length ? refusals.join(" ") : null);
    if (!added.length) return;
    setFiles((list) => [...list, ...added]);
    for (const a of added) startUpload(a.key, sources.current.get(a.key)!);
  };

  const removeFile = (key: string) => {
    uploads.current.get(key)?.abort();
    uploads.current.delete(key);
    sources.current.delete(key);
    setFiles((list) => {
      const gone = list.find((f) => f.key === key);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return list.filter((f) => f.key !== key);
    });
  };

  const retryFile = (key: string) => {
    const file = sources.current.get(key);
    if (file) startUpload(key, file);
  };

  const format = (kind: Format) => {
    const el = inputRef.current;
    if (!el || locked) return;
    const next = applyFormat(text, el.selectionStart, el.selectionEnd, kind);
    setText(next.text);
    setCaret(next.selEnd);
    el.focus();
    // After React writes the new value.
    window.requestAnimationFrame(() => el.setSelectionRange(next.selStart, next.selEnd));
  };

  /** A format button keeps focus (and the selection) in the box. */
  const fmtButton = (kind: Format, label: string, face: ReactNode) => (
    <button type="button" title={label} aria-label={label} onMouseDown={(e) => e.preventDefault()} onClick={() => format(kind)}>
      {face}
    </button>
  );

  useEffect(() => saveDraft(convId, { text, picked, important }), [convId, text, picked, important]);

  // Put the caret after an inserted "@Full Name ".
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (el && nextCaret.current !== null) {
      el.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = null;
    }
  }, [text]);

  const edit = (value: string, at: number) => {
    setText(value);
    setCaret(at);
    const t = mentionAt(value, at);
    if (!t || t.start !== dismissed) setDismissed(null);
  };

  const pick = (p: PortalPerson) => {
    if (!trigger) return;
    const next = insertMention(text, trigger.start, caret, p.name);
    setText(next.text);
    setCaret(next.caret);
    nextCaret.current = next.caret;
    setDismissed(trigger.start);
    setPicked((list) => (list.some((m) => m.sub === p.sub) ? list : [...list, { sub: p.sub, name: p.name }]));
    inputRef.current?.focus();
  };

  const submit = () => {
    if (!canSend) return;
    onSend({
      body,
      mentions: mentions ? mentionsIn(body, picked) : [],
      important: importantBox && important,
      attachments: files.map((f) => ({ id: f.id!, kind: f.kind, name: f.name, size: f.size })),
    });
    for (const f of files) if (f.preview) URL.revokeObjectURL(f.preview);
    sources.current.clear();
    setFiles([]);
    setFileNote(null);
    setText("");
    setCaret(0);
    setPicked([]);
    setDismissed(null);
    setImportant(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (listOpen && trigger) {
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissed(trigger.start);
        return;
      }
      if (showList && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        setActive((people.length + activeIndex + (e.key === "ArrowDown" ? 1 : -1)) % people.length);
        return;
      }
      const choice = people[activeIndex];
      if (choice && e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        pick(choice);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div
      className={`composer${dragging ? " dragging" : ""}`}
      onDragOver={(e) => {
        if (locked || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (locked || !e.dataTransfer.files.length) return;
        e.preventDefault();
        setDragging(false);
        addFiles([...e.dataTransfer.files]);
      }}
    >
      {top}
      {showList ? (
        <div className="mentions" id={listId} role="listbox" aria-label="People to mention">
          {people.map((p, i) => (
            <div
              key={p.sub}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === activeIndex}
              className="person"
              // Keep focus in the box, so the list stays open and the caret stays put.
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(p)}
            >
              <Avatar name={p.name} role={p.role} />
              <span className="nm">{p.name}</span>
              <span className="muted">{personLine(p)}</span>
            </div>
          ))}
        </div>
      ) : null}
      {noMatch ? (
        <div className="mentions">
          <p className="muted">Nobody by that name here.</p>
        </div>
      ) : null}
      <span className="sr-only" role="status">
        {showList
          ? `${plural(people.length, "person", "people")} to mention. Up and down to choose, Enter to pick.`
          : noMatch
            ? "Nobody by that name here."
            : ""}
      </span>
      {files.length ? (
        <ul className="tray" aria-label="Attachments">
          {files.map((f) => (
            <li key={f.key} className={`att ${f.kind} ${f.state}`}>
              {f.preview ? (
                <img src={f.preview} alt="" />
              ) : (
                <span className="att-icon" aria-hidden="true">
                  <Icon name="file" />
                </span>
              )}
              <span className="att-text">
                <span className="att-name" title={f.name}>
                  {f.name}
                </span>
                <span className="att-meta">
                  {f.state === "failed"
                    ? f.error
                    : f.state === "uploading"
                      ? `Uploading ${Math.round(f.progress * 100)}%`
                      : formatBytes(f.size)}
                </span>
                {f.state === "uploading" ? (
                  <progress max={1} value={f.progress} aria-label={`Uploading ${f.name}`} />
                ) : null}
              </span>
              {f.state === "failed" ? (
                <button type="button" className="linkbtn" onClick={() => retryFile(f.key)}>
                  Retry
                </button>
              ) : null}
              <button type="button" className="att-x" aria-label={`Remove ${f.name}`} onClick={() => removeFile(f.key)}>
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {fileNote ? (
        <p className="err" role="alert">
          {fileNote}
        </p>
      ) : null}
      {locked ? null : (
        <div className="fmtbar" role="toolbar" aria-label="Formatting and attachments">
          <span className="fmt">
            {fmtButton("bold", "Bold", <b>B</b>)}
            {fmtButton("italic", "Italic", <i>I</i>)}
            {fmtButton("link", "Link", "Link")}
            {fmtButton("list", "List", "List")}
            {fmtButton("code", "Code", <code>{"</>"}</code>)}
            <span className="sep" aria-hidden="true" />
          </span>
          <button type="button" title="Attach a file, up to 100 MB" onClick={() => fileInput.current?.click()}>
            <Icon name="attach" />
            <span>Attach</span>
          </button>
          <button type="button" title="Add a photo, up to 25 MB" onClick={() => photoInput.current?.click()}>
            <Icon name="photo" />
            <span>Photo</span>
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              addFiles([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
          <input
            ref={photoInput}
            type="file"
            accept={PHOTO_ACCEPT}
            multiple
            hidden
            onChange={(e) => {
              addFiles([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
        </div>
      )}
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          submit();
        }}
      >
        {locked ? null : (
          <span className="att-inline">
            <button type="button" aria-label="Attach a file" onClick={() => fileInput.current?.click()}>
              <Icon name="attach" />
            </button>
            <button type="button" aria-label="Add a photo" onClick={() => photoInput.current?.click()}>
              <Icon name="photo" />
            </button>
          </span>
        )}
        <label htmlFor="composer-input" className="sr-only">
          Message
        </label>
        <textarea
          ref={inputRef}
          id="composer-input"
          rows={Math.min(6, Math.max(1, text.split("\n").length))}
          value={text}
          placeholder={placeholder}
          onChange={(e) => edit(e.target.value, e.target.selectionStart)}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            const pasted = [...e.clipboardData.files];
            if (pasted.length) {
              e.preventDefault();
              addFiles(pasted);
            }
          }}
          onFocus={() => {
            window.clearTimeout(blurTimer.current);
            setFocused(true);
          }}
          // A short delay so a tap on a name lands before the list closes.
          onBlur={() => {
            blurTimer.current = window.setTimeout(() => setFocused(false), 150);
          }}
          aria-describedby="composer-hint"
          aria-autocomplete={mentions ? "list" : undefined}
          aria-controls={showList ? listId : undefined}
          aria-activedescendant={showList ? `${listId}-${activeIndex}` : undefined}
          autoComplete="off"
          disabled={locked}
        />
        <button className="btn" type="submit" disabled={!canSend}>
          Send
        </button>
      </form>
      {importantBox && !locked ? (
        <Check checked={important} onChange={setImportant}>
          Important: email everyone now
          <span className="help">
            {notifications.activityEmails
              ? "Use it rarely. It skips the summary and emails every athlete right away."
              : "Emails are off for now, so this only marks the post as important."}
          </span>
        </Check>
      ) : null}
      {warning ? (
        <span className="note" role="status">
          {warning}
        </span>
      ) : null}
      <span id="composer-hint" className="sr-only">
        {[hint, mentions ? "Type @ to mention someone." : "", "Markdown works. Enter sends, Shift+Enter adds a line."]
          .filter(Boolean)
          .join(" ")}
      </span>
    </div>
  );
}
