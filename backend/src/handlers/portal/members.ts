/**
 * Portal members and settings (portal API):
 *
 *   GET   /v1/members          roster: athletes, guests, staff (staff + admin)
 *   POST  /v1/members          give an existing niltv.com account access, or
 *                              invite an email with no account yet (202)
 *                              (guests: staff + admin; any other role: admin)
 *   GET   /v1/invites          people invited who have not signed in yet (staff + admin)
 *   POST  /v1/invites/{email}/resend   send the invite email again (once an hour)
 *   DELETE /v1/invites/{email} cancel an invite
 *   PATCH /v1/members/{sub}    edit a member (see canEdit for who may change what)
 *   POST  /v1/athletes/applicants/invite   invite applicants to create an account,
 *                              also before onboarding is accepted (admin; once a day each)
 *   GET   /v1/athletes/pending accepted athletes with no account yet (staff + admin)
 *   POST  /v1/athletes/pending/{id}/invite   send the invite now (admin; once a day each)
 *   POST  /v1/athletes/pending/{id}/link     connect them to an account on another email (admin)
 *   GET   /v1/settings         admin settings
 *   PUT   /v1/settings
 *
 * Channel memberships follow every change to role, status, campus or sport.
 */
import {
  ApiError,
  ApplicantInviteRequest,
  type ApplicantInviteOutcome,
  ApplicantInviteResponse,
  ApplicantsResponse,
  EARLY_INVITE_STAGES,
  MemberAddRequest,
  type MemberInvite,
  MemberInviteResponse,
  MemberInvitesResponse,
  MemberListResponse,
  MemberUpdateRequest,
  PendingAthletesResponse,
  PendingLinkRequest,
  type PortalMember,
  PortalMember as PortalMemberSchema,
  PortalSettings,
  firstSafeName,
  isStaffRole,
} from "@niltv/types";
import { json } from "../../lib/http";
import { type Caller, can, conflictResult, denied } from "../../lib/portal/access";
import { deleteUnfinished, findAccountByEmail, lookupEmail, nameFromEmail } from "../../lib/portal/accounts";
import {
  STAGE,
  applicationBasics,
  buildApplicants,
  fetchApplications,
  verifiedAccountEmails,
} from "../../lib/portal/applicants";
import { audit } from "../../lib/portal/audit";
import { dashboardApiKey } from "../../lib/roster";
import { leaveAllGroups, syncChannelMemberships } from "../../lib/portal/conversations";
import { createMember, getMember, getSettings, listMembers, putMember, putSettings } from "../../lib/portal/members";
import { siteSignupUrl } from "../../lib/portal/emails";
import { enqueue, enqueueOrThrow } from "../../lib/portal/notify";
import { claimInvite, deletePending, getPending, listPending, releaseInvite, savePending } from "../../lib/portal/pending";
import {
  claimInviteSend,
  deleteInvite,
  getInvite,
  listInvites,
  releaseInviteSend,
  saveInvite,
} from "../../lib/portal/invites";
import { badRequest, notFound, ok, portalHandler } from "../../lib/portal/router";

type MemberUpdate = ReturnType<typeof MemberUpdateRequest.parse>;

/**
 * Queue the create-your-account invite for a pending athlete, at most once a
 * day each. "wait": one went out in the last 24 hours. "failed": the notice
 * never reached the queue, so the hold is given back.
 */
async function sendPendingInvite(id: number, email: string, at: Date): Promise<"sent" | "wait" | "failed"> {
  if (!(await claimInvite(id, at))) return "wait";
  try {
    // Starting over: a sign-up left unfinished on this address would block them.
    await deleteUnfinished((await lookupEmail(email)).unfinished);
    await enqueueOrThrow({ type: "invite", applicationId: id });
    return "sent";
  } catch (err) {
    console.error("portal: invite not queued", id, err);
    await releaseInvite(id, at);
    return "failed";
  }
}

function dashboardConfig(): { baseUrl: string; keyParam: string } {
  const baseUrl = process.env.DASHBOARD_API_URL;
  const keyParam = process.env.DASHBOARD_API_KEY_PARAM;
  if (!baseUrl || !keyParam) throw new Error("DASHBOARD_API_URL / DASHBOARD_API_KEY_PARAM unset");
  return { baseUrl, keyParam };
}

const noAccountResult = () =>
  json(
    404,
    ApiError.parse({
      error: "NO_ACCOUNT",
      message: `No confirmed niltv.com account uses that email. Ask them to create one at ${siteSignupUrl()}, then try again.`,
    }),
  );

/**
 * Admins may change anything except their own role and status (no locking
 * yourself out). Staff may edit guests (name, note, status) and athletes'
 * roster fields (name, campus, sport); never roles, and never staff rows.
 */
export function canEdit(caller: Caller, target: PortalMember, update: MemberUpdate): boolean {
  if (caller.member.role === "admin") {
    if (target.sub === caller.sub && (update.role !== undefined || update.status !== undefined)) return false;
    return true;
  }
  if (caller.member.role !== "staff") return false;
  if (update.role !== undefined || update.desks !== undefined) return false;
  if (target.role === "guest") return true;
  if (target.role === "athlete") return update.status === undefined && update.note === undefined;
  return false;
}

/**
 * Guests: staff and admins; any other role: admins. Adding a disabled or
 * waiting account under another role brings it back, so that needs
 * manageAccess too, whatever the requested role.
 */
export function canAdd(caller: Caller, role: PortalMember["role"], existing?: PortalMember): boolean {
  if (!can(caller, role === "guest" ? "manageGuests" : "manageAccess")) return false;
  if (existing && existing.role !== role && !can(caller, "manageAccess")) return false;
  return true;
}

/** An address from a path: API Gateway may hand it over still encoded. */
function emailParam(raw: string): string | undefined {
  let value = raw;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  value = value.trim().toLowerCase();
  return value.includes("@") && value.length <= 254 ? value : undefined;
}

/**
 * Queue the invite email unless one went out in the last hour. Returns
 * "sent", "wait" (too soon) or "failed" (queueing failed; the hold is released).
 */
async function sendInvite(email: string, at: Date): Promise<"sent" | "wait" | "failed"> {
  if (!(await claimInviteSend(email, at))) return "wait";
  try {
    // Starting over: a sign-up left unfinished on this address would block
    // them. One started in the last hour may be in progress, so it stays.
    const stale = (await lookupEmail(email)).unfinished.filter((u) => at.getTime() - u.createdAt.getTime() >= 60 * 60 * 1000);
    await deleteUnfinished(stale);
    await enqueueOrThrow({ type: "member.invite", email });
    return "sent";
  } catch (err) {
    console.error("portal: invite not queued", email, err);
    await releaseInviteSend(email, at);
    return "failed";
  }
}

const inviteFailed = () =>
  json(503, ApiError.parse({ error: "TRY_AGAIN", message: "The invite is saved but the email did not go out. Use Resend in a minute." }));

export const handler = portalHandler({
  "GET /v1/members": async ({ caller }) => {
    if (!can(caller, "viewRoster")) return denied();
    return ok(MemberListResponse.parse({ members: await listMembers() }));
  },

  "POST /v1/members": async ({ caller, body, rejectBody }) => {
    const req = body(MemberAddRequest);
    if (!req) return rejectBody(MemberAddRequest);
    if (!canAdd(caller, req.role)) return denied();

    const account = await findAccountByEmail(req.email);
    if (!account) {
      // No account yet: save who they will be and email them a link to create one.
      const at = new Date();
      const invite: MemberInvite = await saveInvite({
        email: req.email,
        role: req.role,
        ...(req.name ? { name: req.name } : {}),
        ...(req.note ? { note: req.note } : {}),
        desks: isStaffRole(req.role) ? (req.desks ?? []) : [],
        ...(req.role === "athlete" && req.campus ? { campus: req.campus } : {}),
        ...(req.role === "athlete" && req.sport ? { sport: req.sport } : {}),
        invitedBySub: caller.sub,
        invitedByName: caller.member.name,
        invitedAt: at.toISOString(),
      });
      audit(caller.sub, "member.invite", invite.email, { after: invite });
      const sent = await sendInvite(invite.email, at);
      if (sent === "failed") return inviteFailed();
      return ok(MemberInviteResponse.parse({ invite: (await getInvite(invite.email)) ?? invite }), 202);
    }
    const existing = await getMember(account.sub);
    if (existing && existing.status === "active") {
      return conflictResult("CONFLICT", `${existing.name} already has portal access as ${existing.role}.`);
    }
    if (!canAdd(caller, req.role, existing)) return denied();

    const now = new Date().toISOString();
    const member: PortalMember = PortalMemberSchema.parse({
      ...(existing ?? {}),
      sub: account.sub,
      email: account.email,
      // req.name passed DisplayName; the fallbacks were typed elsewhere and are checked here.
      name: req.name ?? firstSafeName([existing?.name, account.name, nameFromEmail(account.email)]),
      role: req.role,
      status: "active",
      desks: isStaffRole(req.role) ? (req.desks ?? []) : [],
      ...(req.note ? { note: req.note } : {}),
      ...(req.role === "athlete" && req.campus ? { campus: req.campus } : {}),
      ...(req.role === "athlete" && req.sport ? { sport: req.sport } : {}),
      edited: [...new Set([...(existing?.edited ?? []), ...(req.name ? ["name"] : []), ...(req.campus ? ["campus"] : []), ...(req.sport ? ["sport"] : [])])],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    if (existing) await putMember(member);
    else if (!(await createMember(member))) return conflictResult("CONFLICT", "That account was just added. Refresh the list.");
    audit(caller.sub, "member.add", member.sub, { before: existing, after: member });
    // An invite left from before they had an account is settled now.
    await deleteInvite(account.email);

    await syncChannelMemberships(member);
    if ((await getSettings()).welcomeEmail) await enqueue({ type: "welcome", sub: member.sub });
    return ok(member, 201);
  },

  "PATCH /v1/members/{sub}": async ({ caller, param, body, rejectBody }) => {
    const update = body(MemberUpdateRequest);
    if (!update) return rejectBody(MemberUpdateRequest);
    const target = await getMember(param("sub"));
    if (!target) return notFound();
    if (!canEdit(caller, target, update)) return denied();

    const edited = new Set(target.edited);
    // A field counts as hand-edited only when the value really changes, so a
    // form that resends unchanged values does not freeze it against the sync.
    for (const field of ["name", "campus", "sport"] as const) {
      if (update[field] !== undefined && (update[field] ?? undefined) !== target[field]) edited.add(field);
    }
    const next: PortalMember = PortalMemberSchema.parse({
      ...target,
      ...(update.role !== undefined ? { role: update.role } : {}),
      ...(update.status !== undefined ? { status: update.status } : {}),
      ...(update.name !== undefined ? { name: update.name } : {}),
      ...(update.note !== undefined ? { note: update.note } : {}),
      ...(update.desks !== undefined ? { desks: update.desks } : {}),
      ...(update.campus !== undefined ? { campus: update.campus ?? undefined } : {}),
      ...(update.sport !== undefined ? { sport: update.sport ?? undefined } : {}),
      edited: [...edited],
      updatedAt: new Date().toISOString(),
    });
    if (!isStaffRole(next.role)) next.desks = [];
    await putMember(next);
    audit(caller.sub, "member.update", next.sub, { before: target, after: next });

    await syncChannelMemberships(next);
    if (next.status === "disabled" && target.status !== "disabled") await leaveAllGroups(next.sub);
    const enabled = target.status !== "active" && next.status === "active";
    if (enabled && (await getSettings()).welcomeEmail) await enqueue({ type: "welcome", sub: next.sub });
    return ok(next);
  },

  "GET /v1/athletes/applicants": async ({ caller }) => {
    if (!can(caller, "viewRoster")) return denied();
    const { baseUrl, keyParam } = dashboardConfig();
    const [apps, emails, members, pending] = await Promise.all([
      dashboardApiKey(keyParam).then((key) => fetchApplications(baseUrl, key)),
      verifiedAccountEmails(),
      listMembers(),
      listPending(),
    ]);
    return ok(ApplicantsResponse.parse({ applicants: buildApplicants(apps, emails, members, pending) }));
  },

  /**
   * Invite applicants to create their account, also before onboarding is
   * accepted (agreement or Stripe still to do). Each gets a pending row; an
   * early one is marked so the roster sync keeps it while onboarding goes on.
   * They join with full athlete access and Home asks them to finish.
   * Not yet reviewed, declined and already-members are skipped.
   */
  "POST /v1/athletes/applicants/invite": async ({ caller, body }) => {
    if (!can(caller, "manageAccess")) return denied();
    const req = body(ApplicantInviteRequest);
    if (!req) return badRequest();
    const { baseUrl, keyParam } = dashboardConfig();
    const [apps, members, pending] = await Promise.all([
      dashboardApiKey(keyParam).then((key) => fetchApplications(baseUrl, key)),
      listMembers(),
      listPending(),
    ]);
    const byId = new Map(apps.map((a) => [a.id, a]));
    const memberApps = new Set(members.filter((m) => m.applicationId !== undefined).map((m) => m.applicationId!));
    const memberEmails = new Set(members.map((m) => m.email.toLowerCase()));
    const known = new Map(pending.map((p) => [p.applicationId, p]));
    const at = new Date();
    const results: { applicationId: number; outcome: ApplicantInviteOutcome }[] = [];

    for (const id of [...new Set(req.applicationIds)]) {
      const app = byId.get(id);
      const stage = app ? STAGE[app.status] : undefined;
      const eligible = stage === "accepted" || (stage !== undefined && EARLY_INVITE_STAGES.includes(stage));
      if (!app || !stage || !eligible || typeof app.email !== "string" || !app.email.includes("@")) {
        results.push({ applicationId: id, outcome: "ineligible" });
        continue;
      }
      const basics = applicationBasics(app);
      if (memberApps.has(id) || memberEmails.has(basics.email)) {
        results.push({ applicationId: id, outcome: "member" });
        continue;
      }
      try {
        const early = stage !== "accepted";
        const prior = known.get(id);
        await savePending({
          applicationId: id,
          ...basics,
          // Only an early row carries its stage; an accepted one is the usual row.
          ...(early ? { stage, early: true, ...(app.international ? { international: true } : {}) } : {}),
          ...(prior?.sentAt ? { sentAt: prior.sentAt } : {}),
          firstSeenAt: at.toISOString(),
        });
        const outcome = await sendPendingInvite(id, basics.email, at);
        if (outcome === "sent") audit(caller.sub, early ? "member.invite.early" : "member.invite", String(id));
        results.push({ applicationId: id, outcome });
      } catch (err) {
        console.error("portal: applicant invite failed", id, err);
        results.push({ applicationId: id, outcome: "failed" });
      }
    }
    return ok(ApplicantInviteResponse.parse({ results }));
  },

  "GET /v1/athletes/pending": async ({ caller }) => {
    if (!can(caller, "viewRoster")) return denied();
    return ok(PendingAthletesResponse.parse({ pending: await listPending() }));
  },

  "GET /v1/invites": async ({ caller }) => {
    if (!can(caller, "viewRoster")) return denied();
    const invites = await listInvites();
    // Staff who manage only guests see only guest invites.
    return ok(MemberInvitesResponse.parse({ invites: invites.filter((i) => canAdd(caller, i.role)) }));
  },

  "POST /v1/invites/{email}/resend": async ({ caller, param }) => {
    const email = emailParam(param("email"));
    const invite = email ? await getInvite(email) : undefined;
    if (!invite) return notFound();
    if (!canAdd(caller, invite.role)) return denied();
    const sent = await sendInvite(invite.email, new Date());
    if (sent === "wait") return conflictResult("CONFLICT", `An invite already went to ${invite.email} in the last hour.`);
    if (sent === "failed") return inviteFailed();
    audit(caller.sub, "member.invite.resend", invite.email);
    return ok(MemberInviteResponse.parse({ invite: (await getInvite(invite.email)) ?? invite }));
  },

  "DELETE /v1/invites/{email}": async ({ caller, param }) => {
    const email = emailParam(param("email"));
    const invite = email ? await getInvite(email) : undefined;
    if (!invite) return notFound();
    if (!canAdd(caller, invite.role)) return denied();
    await deleteInvite(invite.email);
    audit(caller.sub, "member.invite.cancel", invite.email, { before: invite });
    return ok({ ok: true });
  },

  "POST /v1/athletes/pending/{id}/invite": async ({ caller, param }) => {
    if (!can(caller, "manageAccess")) return denied();
    const id = Number(param("id"));
    if (!Number.isInteger(id)) return notFound();
    const row = await getPending(id);
    if (!row) return notFound();
    const at = new Date();
    const outcome = await sendPendingInvite(id, row.email, at);
    if (outcome === "wait") return conflictResult("CONFLICT", `An invite already went to ${row.email} in the last 24 hours.`);
    if (outcome === "failed") {
      return json(503, ApiError.parse({ error: "TRY_AGAIN", message: "The invite did not go out. Try again in a minute." }));
    }
    audit(caller.sub, "member.invite", String(id));
    return ok((await getPending(id)) ?? row);
  },

  /**
   * The safe stand-in for matching on a second email: a person looks at it.
   * The account still has to be confirmed and verified. Roster fields follow on
   * the next sync, which now finds the member by application id.
   */
  "POST /v1/athletes/pending/{id}/link": async ({ caller, param, body }) => {
    if (!can(caller, "manageAccess")) return denied();
    const req = body(PendingLinkRequest);
    if (!req) return badRequest();
    const id = Number(param("id"));
    if (!Number.isInteger(id)) return notFound();
    const row = await getPending(id);
    if (!row) return notFound();
    const account = await findAccountByEmail(req.email);
    if (!account) return noAccountResult();

    const existing = await getMember(account.sub);
    if (existing && existing.role !== "athlete") {
      return conflictResult("CONFLICT", `That account is ${existing.role} in the portal, not an athlete.`);
    }
    if (existing?.applicationId !== undefined && existing.applicationId !== id) {
      return conflictResult("CONFLICT", `${existing.name} is already linked to another application.`);
    }
    const now = new Date().toISOString();
    const member: PortalMember = PortalMemberSchema.parse({
      ...(existing ?? {
        sub: account.sub,
        email: account.email,
        name: firstSafeName([row.name, nameFromEmail(account.email)]),
        ...(row.campus ? { campus: row.campus } : {}),
        ...(row.school ? { school: row.school } : {}),
        ...(row.sport ? { sport: row.sport } : {}),
        role: "athlete",
        status: "ready",
        desks: [],
        edited: [],
        createdAt: now,
      }),
      applicationId: id,
      updatedAt: now,
    });
    if (existing) await putMember(member);
    else if (!(await createMember(member))) return conflictResult("CONFLICT", "That account was just added. Refresh the list.");
    await deletePending(id);
    audit(caller.sub, "member.link", member.sub, { before: existing, after: member });
    return ok(member);
  },

  "GET /v1/settings": async ({ caller }) => {
    if (!can(caller, "manageAccess")) return denied();
    return ok(await getSettings());
  },

  "PUT /v1/settings": async ({ caller, body }) => {
    if (!can(caller, "manageAccess")) return denied();
    const settings = body(PortalSettings);
    if (!settings) return badRequest();
    const before = await getSettings();
    await putSettings(settings);
    audit(caller.sub, "settings.update", "settings", { before, after: settings });
    return ok(settings);
  },
});
