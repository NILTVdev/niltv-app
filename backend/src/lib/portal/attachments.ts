/**
 * Photos and files sent in messages.
 *
 * The browser asks for an upload link (POST .../attachments), which writes a
 * CONV#{id} / ATT#{id} row naming the sender, and puts the file straight into
 * the submissions bucket under messages/. The object goes up tagged
 * pending=1, and a lifecycle rule clears pending objects after a day, so an
 * upload nobody sends cleans itself up. Sending checks the row and the object,
 * clears the tag, and the send transaction removes the row, so one upload goes
 * out in one message only.
 *
 * Reading: every link is signed per request for someone who can read the
 * thread. Files always download (attachment, octet-stream); only JPG, PNG
 * and WebP show inline, so nothing uploaded can run in the portal.
 */
import { type AttachmentKind, type MessageAttachment, attachmentKind, attachmentLimit } from "@niltv/types";
import { z } from "zod";
import { safeFileName } from "./hub";

export const PENDING_TAG = "pending=1";

/** How long an upload link and a read link last. The thread poll re-reads the newest page well inside this. */
export const UPLOAD_LINK_SECONDS = 30 * 60;
export const READ_LINK_SECONDS = 6 * 60 * 60;

export const StoredAttachment = z.object({
  id: z.string(),
  kind: z.enum(["image", "file"]),
  name: z.string(),
  size: z.number(),
  type: z.string(),
  key: z.string(),
});
export type StoredAttachment = z.infer<typeof StoredAttachment>;

/** The ATT row: the attachment plus who may send it. */
export const PendingAttachment = StoredAttachment.extend({ authorSub: z.string(), at: z.string() });
export type PendingAttachment = z.infer<typeof PendingAttachment>;

export const attachmentKey = (convId: string, id: string, name: string): string =>
  `messages/${convId}/${id}/${safeFileName(name)}`;

/** The type the upload is signed with: a photo keeps its own, everything else is plain bytes. */
export const uploadType = (kind: AttachmentKind, type: string): string =>
  kind === "image" ? type.toLowerCase() : "application/octet-stream";

export function newAttachment(
  convId: string,
  id: string,
  authorSub: string,
  req: { name: string; size: number; type: string },
  at: string,
): PendingAttachment {
  const kind = attachmentKind(req.type);
  return {
    id,
    kind,
    name: req.name.trim(),
    size: req.size,
    type: uploadType(kind, req.type),
    key: attachmentKey(convId, id, req.name),
    authorSub,
    at,
  };
}

export type AttachmentProblem = "missing" | "not-yours" | "not-uploaded" | "wrong-size";

/**
 * Can this sender put this upload in a message? `landed` is the size S3 holds,
 * undefined when nothing arrived.
 */
export function checkAttachment(
  row: PendingAttachment | undefined,
  senderSub: string,
  landed: number | undefined,
): AttachmentProblem | undefined {
  if (!row) return "missing";
  if (row.authorSub !== senderSub) return "not-yours";
  if (landed === undefined) return "not-uploaded";
  if (landed !== row.size || landed > attachmentLimit(row.kind)) return "wrong-size";
  return undefined;
}

export const PROBLEM_TEXT: Record<AttachmentProblem, string> = {
  missing: "An attachment is no longer available. Remove it and attach it again.",
  "not-yours": "An attachment is no longer available. Remove it and attach it again.",
  "not-uploaded": "An attachment has not finished uploading. Wait for it, or attach it again.",
  "wrong-size": "An attachment did not upload whole. Remove it and attach it again.",
};

export const toStored = ({ authorSub: _a, at: _t, ...rest }: PendingAttachment): StoredAttachment => rest;

export const presentAttachment = (a: StoredAttachment, url?: string): MessageAttachment => ({
  id: a.id,
  kind: a.kind,
  name: a.name,
  size: a.size,
  type: a.type,
  ...(url ? { url } : {}),
});

/** The stored list on a message row; anything malformed is dropped. */
export function readAttachments(value: unknown): StoredAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v) => {
    const parsed = StoredAttachment.safeParse(v);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Read-link options: photos inline as their own type, files as a download. */
export function readDisposition(a: StoredAttachment): { ResponseContentType: string; ResponseContentDisposition: string } {
  const name = safeFileName(a.name);
  return a.kind === "image"
    ? { ResponseContentType: a.type, ResponseContentDisposition: `inline; filename="${name}"` }
    : { ResponseContentType: "application/octet-stream", ResponseContentDisposition: `attachment; filename="${name}"` };
}

/** Markdown marks out, for the inbox line and notifications. */
export const plainText = (markdown: string): string =>
  markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/```[^\n]*\n?/g, "")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|\W)[*_](\S[^*_]*?)[*_](?=\W|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();

/** What a message says in one line: its text, or what it carries. */
export function messageLine(body: string, attachments: readonly { kind: AttachmentKind }[] = []): string {
  const text = plainText(body);
  if (text) return text;
  const photos = attachments.filter((a) => a.kind === "image").length;
  const files = attachments.length - photos;
  if (photos && files) return `Sent ${attachments.length} attachments`;
  if (photos) return photos === 1 ? "Sent a photo" : `Sent ${photos} photos`;
  if (files) return files === 1 ? "Sent a file" : `Sent ${files} files`;
  return "";
}
