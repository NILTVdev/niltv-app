/**
 * Portal messaging (portal API):
 *
 *   GET  /v1/inbox                                   every thread the caller can read
 *   POST /v1/desks                                   open a desk thread
 *   POST /v1/groups · PUT /v1/groups/{id}            admins: create and edit groups
 *   GET  /v1/conversations/{id}                      thread detail + members
 *   GET  /v1/conversations/{id}/messages             history (?before=) or delta poll (?after=)
 *   POST /v1/conversations/{id}/attachments          a link to upload one photo or file for the next send
 *   POST /v1/conversations/{id}/messages             send (Markdown, @mentions, attachments; staff may flag an announcement important)
 *   GET  /v1/conversations/{id}/people?q=            who the @ list offers
 *   POST /v1/conversations/{id}/read                 move the read marker
 *   PUT  /v1/conversations/{id}/mute
 *   POST /v1/conversations/{id}/messages/{messageId}/hide   staff
 *
 * Access is decided per request from the membership row (convAccess), so a
 * removed member is locked out on their next call.
 */
import { DeleteObjectTaggingCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import {
  AttachmentStartRequest,
  AttachmentStartResponse,
  ConversationDetail,
  MAX_MESSAGE_FILE_BYTES,
  MAX_MESSAGE_IMAGE_BYTES,
  GroupUpsertRequest,
  HideMessageRequest,
  InboxResponse,
  MessagesResponse,
  MuteRequest,
  OpenDeskRequest,
  PeopleResponse,
  PortalAck,
  type PortalMember,
  type PortalPerson,
  ReadRequest,
  SendMessageRequest,
  desksFor,
  isStaffRole,
} from "@niltv/types";
import { convAttachmentKey, convClientMsgKey, getDocClient } from "../../lib/db";
import { type Result, can, conflictResult, denied } from "../../lib/portal/access";
import {
  PENDING_TAG,
  PROBLEM_TEXT,
  PendingAttachment,
  READ_LINK_SECONDS,
  type StoredAttachment,
  UPLOAD_LINK_SECONDS,
  type AttachmentLinks,
  checkAttachment,
  downloadDisposition,
  newAttachment,
  previewDisposition,
} from "../../lib/portal/attachments";
import { audit } from "../../lib/portal/audit";
import {
  AttachmentGoneError,
  type ConvAccess,
  type ConvMeta,
  type Membership,
  convAccess,
  createGroup,
  getConv,
  getMembership,
  inbox,
  joinConversation,
  leaveConversation,
  listMessages,
  markRead,
  memberSubs,
  mentionable,
  noteMentions,
  openDeskThread,
  presentMessage,
  sendMessage,
  setHidden,
  setMuted,
  summarize,
  updateGroupInfo,
  visibleAttachments,
} from "../../lib/portal/conversations";
import { newPortalId } from "../../lib/portal/ids";
import { formerMember, getMember, getMembers, listMembers, toPerson } from "../../lib/portal/members";
import { enqueue } from "../../lib/portal/notify";
import { type RouteContext, badRequest, notFound, ok, portalHandler } from "../../lib/portal/router";

const table = (): string => process.env.TABLE_NAME ?? "";
const bucket = (): string => process.env.SUBMISSIONS_BUCKET ?? "";

let s3: S3Client | undefined;
/** No SDK checksum on signed uploads: it would be the checksum of an empty body, and S3 would refuse the file. */
const getS3 = (): S3Client => (s3 ??= new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED" }));

const MB = 1024 ** 2;
const TOO_LARGE = `Photos can be up to ${MAX_MESSAGE_IMAGE_BYTES / MB} MB and other files up to ${MAX_MESSAGE_FILE_BYTES / MB} MB.`;

const signGet = (key: string, served: { ResponseContentType: string; ResponseContentDisposition: string }) =>
  getSignedUrl(getS3(), new GetObjectCommand({ Bucket: bucket(), Key: key, ...served }), { expiresIn: READ_LINK_SECONDS });

/** Download and preview links for every attachment on the page. Signing is local, so this costs no network call. */
async function readLinks(attachments: readonly StoredAttachment[]): Promise<Map<string, AttachmentLinks>> {
  const links = await Promise.all(
    attachments.map(async (a): Promise<AttachmentLinks> => {
      const preview = previewDisposition(a);
      const [url, previewUrl] = await Promise.all([
        signGet(a.key, downloadDisposition(a)),
        preview ? signGet(a.key, preview) : Promise.resolve(undefined),
      ]);
      return previewUrl ? { url, previewUrl } : { url };
    }),
  );
  return new Map(attachments.map((a, i) => [a.id, links[i]!]));
}

/** The size S3 holds for a key, or undefined when nothing landed. */
async function landedSize(key: string): Promise<number | undefined> {
  try {
    const head = await getS3().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return head.ContentLength;
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === "NotFound" || e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404) return undefined;
    throw err;
  }
}

/** Check every upload a send names, and keep each from expiring. Returns the rows, or why not. */
async function claimAttachments(
  convId: string,
  senderSub: string,
  ids: readonly string[],
): Promise<{ rows: PendingAttachment[] } | { problem: string }> {
  const rows: PendingAttachment[] = [];
  for (const id of [...new Set(ids)]) {
    const out = await getDocClient().send(new GetCommand({ TableName: table(), Key: convAttachmentKey(convId, id) }));
    const parsed = PendingAttachment.safeParse(out.Item ?? {});
    const row = parsed.success ? parsed.data : undefined;
    const problem = checkAttachment(row, senderSub, row ? await landedSize(row.key) : undefined);
    if (problem || !row) return { problem: PROBLEM_TEXT[problem ?? "missing"] };
    rows.push(row);
  }
  for (const row of rows) await getS3().send(new DeleteObjectTaggingCommand({ Bucket: bucket(), Key: row.key }));
  return { rows };
}

type Opened =
  | { refused: Result }
  | { meta: ConvMeta; membership: Membership | undefined; access: ConvAccess };

/** Load the thread and the caller's access to it, or the refusal. */
async function open(ctx: RouteContext): Promise<Opened> {
  const meta = await getConv(ctx.param("id"));
  if (!meta) return { refused: notFound() };
  const membership = await getMembership(ctx.caller.sub, meta.id);
  const access = convAccess(ctx.caller.member, meta, membership);
  if (!access.read) return { refused: notFound() };
  return { meta, membership, access };
}

async function peopleOf(meta: ConvMeta, known?: readonly string[]): Promise<PortalPerson[]> {
  if (meta.kind === "channel") return [];
  const subs = known ?? (await memberSubs(meta.id));
  const found = await getMembers(subs);
  return subs.map((sub) => {
    const m = found.get(sub);
    return m ? toPerson(m) : formerMember(sub);
  });
}

/** Desk threads, staff viewers only: each author's account email (see presentMessage). */
async function authorEmails(meta: ConvMeta, viewer: PortalMember, subs: readonly string[]): Promise<Map<string, string>> {
  if (meta.kind !== "desk" || !isStaffRole(viewer.role) || subs.length === 0) return new Map();
  const found = await getMembers([...new Set(subs)]);
  return new Map([...found.values()].map((m) => [m.sub, m.email]));
}

/** People offered in the @ list: those who can read the thread. Staff only show to staff, who sign as the team. */
const PEOPLE_LIMIT = 20;

async function mentionCandidates(meta: ConvMeta, viewer: PortalMember, q: string): Promise<PortalPerson[]> {
  if (meta.kind === "desk") return [];
  const members = [...(await getMembers(await memberSubs(meta.id))).values()];
  const staff = isStaffRole(viewer.role) ? (await listMembers()).filter((m) => isStaffRole(m.role)) : [];
  const seen = new Set<string>();
  const needle = q.trim().toLowerCase();
  return [...members, ...staff]
    .filter((m) => m.status === "active" && m.sub !== viewer.sub && !seen.has(m.sub) && seen.add(m.sub))
    .filter((m) => isStaffRole(viewer.role) || !isStaffRole(m.role))
    .filter((m) => !needle || m.name.toLowerCase().includes(needle))
    .sort((a, b) => {
      const pa = a.name.toLowerCase().startsWith(needle) ? 0 : 1;
      const pb = b.name.toLowerCase().startsWith(needle) ? 0 : 1;
      return pa - pb || a.name.localeCompare(b.name);
    })
    .slice(0, PEOPLE_LIMIT)
    .map(toPerson);
}

/**
 * Add and remove group members to match `want`. Only active members can be
 * added. Returns who is in the group now: the member index lags writes, so
 * the reply must not read it back.
 */
async function setGroupMembers(meta: ConvMeta, want: readonly string[]): Promise<string[]> {
  const current = new Set(await memberSubs(meta.id));
  const wanted = new Set(want);
  const active = await getMembers([...wanted].filter((sub) => !current.has(sub)));
  const kept = [...current].filter((sub) => wanted.has(sub));
  for (const sub of current) if (!wanted.has(sub)) await leaveConversation(sub, meta.id);
  const added: string[] = [];
  for (const member of active.values()) {
    if (member.status === "active") {
      await joinConversation(member.sub, meta);
      added.push(member.sub);
    }
  }
  return [...kept, ...added];
}

export const handler = portalHandler({
  "GET /v1/inbox": async ({ caller }) => ok(InboxResponse.parse({ conversations: await inbox(caller.member) })),

  "POST /v1/desks": async ({ caller, body }) => {
    const req = body(OpenDeskRequest);
    if (!req) return badRequest();
    const me = caller.member;
    if (!desksFor(me.role).includes(req.desk)) return denied();
    let person = me;
    if (isStaffRole(me.role)) {
      // Staff start a thread with an athlete or guest, on a desk that person may use.
      if (!req.personSub) return badRequest("personSub is required");
      const target = await getMember(req.personSub);
      if (!target || target.status !== "active" || isStaffRole(target.role)) return notFound();
      if (!desksFor(target.role).includes(req.desk)) return denied();
      person = target;
    }
    const meta = await openDeskThread(req.desk, person);
    return ok(summarize(meta, me, await getMembership(caller.sub, meta.id)));
  },

  "POST /v1/groups": async ({ caller, body }) => {
    if (!can(caller, "manageGroups")) return denied();
    const req = body(GroupUpsertRequest);
    if (!req) return badRequest();
    const meta = await createGroup({ id: newPortalId("grp"), title: req.title, about: req.about, createdBySub: caller.sub });
    const members = await setGroupMembers(meta, req.memberSubs);
    audit(caller.sub, "group.create", meta.id, { after: { title: req.title, about: req.about, memberSubs: req.memberSubs } });
    const fresh = (await getConv(meta.id)) ?? meta;
    return ok(
      ConversationDetail.parse({ ...summarize(fresh, caller.member, undefined), members: await peopleOf(fresh, members) }),
      201,
    );
  },

  "PUT /v1/groups/{id}": async ({ caller, body, param }) => {
    if (!can(caller, "manageGroups")) return denied();
    const req = body(GroupUpsertRequest);
    if (!req) return badRequest();
    const meta = await getConv(param("id"));
    if (!meta || meta.kind !== "group") return notFound();
    await updateGroupInfo(meta, req.title, req.about);
    const members = await setGroupMembers(meta, req.memberSubs);
    audit(caller.sub, "group.update", meta.id, { before: { title: meta.title, about: meta.about }, after: { title: req.title, about: req.about, memberSubs: req.memberSubs } });
    const fresh = (await getConv(meta.id)) ?? meta;
    return ok(ConversationDetail.parse({ ...summarize(fresh, caller.member, undefined), members: await peopleOf(fresh, members) }));
  },

  "GET /v1/conversations/{id}": async (ctx) => {
    const thread = await open(ctx);
    if ("refused" in thread) return thread.refused;
    const { meta, membership } = thread;
    return ok(
      ConversationDetail.parse({ ...summarize(meta, ctx.caller.member, membership), members: await peopleOf(meta) }),
    );
  },

  "GET /v1/conversations/{id}/messages": async (ctx) => {
    const thread = await open(ctx);
    if ("refused" in thread) return thread.refused;
    const limit = Number(ctx.query("limit") ?? "50");
    const page = await listMessages(thread.meta.id, {
      before: ctx.query("before"),
      after: ctx.query("after"),
      limit: Number.isFinite(limit) ? limit : 50,
    });
    const emails = await authorEmails(thread.meta, ctx.caller.member, page.messages.map((m) => m.authorSub));
    const links = await readLinks(page.messages.flatMap((m) => visibleAttachments(m, ctx.caller.member)));
    return ok(
      MessagesResponse.parse({
        messages: page.messages.map((m) => presentMessage(m, ctx.caller.member, thread.meta, emails, links)),
        ...(page.before ? { before: page.before } : {}),
        lastSeq: thread.meta.seq,
      }),
    );
  },

  "POST /v1/conversations/{id}/messages": async (ctx) => {
    const thread = await open(ctx);
    if ("refused" in thread) return thread.refused;
    if (!thread.access.post) return denied("STAFF_ONLY", "Only staff post here.");
    const req = ctx.body(SendMessageRequest);
    if (!req) return badRequest();
    let attachments: PendingAttachment[] = [];
    if (req.attachmentIds.length) {
      // A resend of a message that already landed: its uploads are spent, so answer before checking them.
      const guard = await getDocClient().send(
        new GetCommand({ TableName: table(), Key: convClientMsgKey(thread.meta.id, req.clientMsgId) }),
      );
      if (guard.Item) return ok(PortalAck.parse({ status: "ok", duplicate: true }));
      const claimed = await claimAttachments(thread.meta.id, ctx.caller.sub, req.attachmentIds);
      if ("problem" in claimed) return conflictResult("ATTACHMENT", claimed.problem);
      attachments = claimed.rows;
    }
    const people = await getMembers(req.mentions);
    const mentioned = await mentionable(thread.meta, ctx.caller.sub, req.mentions, people);
    const important = req.important && thread.access.staff && thread.meta.scope?.type === "announcements";
    let sent: Awaited<ReturnType<typeof sendMessage>>;
    try {
      sent = await sendMessage(ctx.caller.member, thread.meta.id, {
        clientMsgId: req.clientMsgId,
        body: req.body,
        mentions: mentioned.map((m) => m.sub),
        important,
        attachments,
      });
    } catch (err) {
      if (err instanceof AttachmentGoneError) return conflictResult("ATTACHMENT", PROBLEM_TEXT.missing);
      throw err;
    }
    if (sent.duplicate || !sent.message) return ok(PortalAck.parse({ status: "ok", duplicate: true }));
    await noteMentions(thread.meta, sent.message.seq, mentioned).catch((err) =>
      console.warn("portal: mention markers failed", err),
    );
    await enqueue({ type: "message", convId: thread.meta.id, messageId: sent.message.id, seq: sent.message.seq });
    const self = new Map([[ctx.caller.sub, ctx.caller.member.email]]);
    const links = await readLinks(sent.message.attachments);
    return ok(presentMessage(sent.message, ctx.caller.member, thread.meta, self, links), 201);
  },

  "POST /v1/conversations/{id}/attachments": async (ctx) => {
    const thread = await open(ctx);
    if ("refused" in thread) return thread.refused;
    if (!thread.access.post) return denied("STAFF_ONLY", "Only staff post here.");
    const req = ctx.body(AttachmentStartRequest);
    if (!req) return badRequest(TOO_LARGE);
    const row = newAttachment(thread.meta.id, newPortalId("att"), ctx.caller.sub, req, new Date().toISOString());
    await getDocClient().send(
      new PutCommand({ TableName: table(), Item: { ...convAttachmentKey(thread.meta.id, row.id), ...row } }),
    );
    // Type, length and the pending tag are all signed: the upload must send them exactly.
    const uploadUrl = await getSignedUrl(
      getS3(),
      new PutObjectCommand({
        Bucket: bucket(),
        Key: row.key,
        ContentType: row.type,
        ContentLength: row.size,
        Tagging: PENDING_TAG,
      }),
      {
        expiresIn: UPLOAD_LINK_SECONDS,
        unhoistableHeaders: new Set(["x-amz-tagging"]),
        signableHeaders: new Set(["content-type", "content-length"]),
      },
    );
    const headers = { "Content-Type": row.type, "x-amz-tagging": PENDING_TAG };
    return ok(AttachmentStartResponse.parse({ id: row.id, kind: row.kind, uploadUrl, headers }), 201);
  },

  "GET /v1/conversations/{id}/people": async (ctx) => {
    const thread = await open(ctx);
    if ("refused" in thread) return thread.refused;
    const q = (ctx.query("q") ?? "").slice(0, 60);
    return ok(PeopleResponse.parse({ people: await mentionCandidates(thread.meta, ctx.caller.member, q) }));
  },

  "POST /v1/conversations/{id}/read": async (ctx) => {
    const thread = await open(ctx);
    if ("refused" in thread) return thread.refused;
    const req = ctx.body(ReadRequest);
    if (!req) return badRequest();
    await markRead(ctx.caller.member, thread.meta, Math.min(req.seq, thread.meta.seq));
    return ok(PortalAck.parse({ status: "ok" }));
  },

  "PUT /v1/conversations/{id}/mute": async (ctx) => {
    const thread = await open(ctx);
    if ("refused" in thread) return thread.refused;
    const req = ctx.body(MuteRequest);
    if (!req) return badRequest();
    await setMuted(ctx.caller.member, thread.meta, req.muted);
    return ok(PortalAck.parse({ status: "ok" }));
  },

  "POST /v1/conversations/{id}/messages/{messageId}/hide": async (ctx) => {
    if (!can(ctx.caller, "moderate")) return denied();
    const thread = await open(ctx);
    if ("refused" in thread) return thread.refused;
    const req = ctx.body(HideMessageRequest);
    if (!req) return badRequest();
    if (!(await setHidden(thread.meta.id, ctx.param("messageId"), req.hidden, ctx.caller.sub))) return notFound();
    audit(ctx.caller.sub, req.hidden ? "message.hide" : "message.unhide", `${thread.meta.id}/${ctx.param("messageId")}`);
    return ok(PortalAck.parse({ status: "ok" }));
  },
});
