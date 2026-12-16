/**
 * portal-roster-sync (scheduled): accepted athletes from dashboard
 * onboarding become portal athletes.
 *
 * "Accepted" in onboarding means the agreement is signed and Stripe is
 * complete (international athletes skip Stripe). Each one is matched to a
 * confirmed niltv.com account by the application's main email. The college
 * email is never used: it is free text, so it cannot be allowed to pick an
 * account. An admin links anyone on another address by hand.
 *
 * Athletes with no account go on the pending list, which staff see on
 * Athletes. Once Settings.welcomeEmail is on, each gets one invite to create
 * an account, retried daily until it really goes out, and a later run picks
 * them up. A sign-up left unfinished for a day is cleared so it cannot block
 * the address.
 *
 * An admin can invite an athlete before onboarding is accepted (an early
 * invite, handlers/portal/members.ts). Their pending row is kept while the
 * application is still in onboarding, and once they are a member this job
 * keeps their `onboarding` stage and Stripe state current, so Home can ask
 * them to finish. Accepted, they follow the normal roster rules.
 *
 * New athletes land as `ready` while Settings.autoEnableAthletes is off
 * (the testing period): an admin enables them in the portal. With it on
 * they are `active` at once and join their channels, and anyone already
 * waiting is released on the next run. Roster fields (campus, sport,
 * school, year, handle) follow the application unless staff edited that
 * field by hand.
 */
import {
  type ApplicantStage,
  CAMPUS_CHANNELS,
  EARLY_INVITE_STAGES,
  type PortalMember,
  PortalMember as PortalMemberSchema,
  firstSafeName,
  stripeForStage,
} from "@niltv/types";
import { STAGE } from "../../lib/portal/applicants";
import { dashboardApiKey } from "../../lib/roster";
import { type UnfinishedSignup, deleteUnfinished, lookupEmail, nameFromEmail } from "../../lib/portal/accounts";
import { syncChannelMemberships } from "../../lib/portal/conversations";
import { createMember, getMember, getSettings, listMembers, putMember } from "../../lib/portal/members";
import { enqueue, enqueueOrThrow } from "../../lib/portal/notify";
import {
  INVITE_COOLDOWN_MS,
  claimInvite,
  deletePending,
  listPending,
  releaseInvite,
  savePending,
} from "../../lib/portal/pending";
import { findProfileIdByHandle } from "../../lib/portal/profiles";

/** The fields this job reads from GET /api/applications/ (dashboard ApplicationOut). */
export interface AcceptedApplication {
  id: number;
  email: string;
  first_name: string | null;
  last_name: string | null;
  university: string | null;
  sport: string | null;
  year: string | null;
  campus_channel: string | null;
  instagram: string | null;
  international: boolean | null;
  status: string;
}

type RosterFields = Pick<
  PortalMember,
  "name" | "campus" | "school" | "sport" | "year" | "instagram" | "applicationId" | "stripe" | "onboarding"
>;

/** An application still in onboarding that an admin may have invited early. */
export interface InProgressApplication {
  stage: ApplicantStage;
  international: boolean;
}

export function rosterFields(app: AcceptedApplication): RosterFields {
  const name = [app.first_name, app.last_name].map((s) => (s ?? "").trim()).filter(Boolean).join(" ");
  const campus = app.campus_channel && CAMPUS_CHANNELS[app.campus_channel] ? app.campus_channel : undefined;
  return {
    // Typed by the athlete on the application, so it gets the display-name rules too.
    name: firstSafeName([name, nameFromEmail(app.email)]),
    ...(campus ? { campus } : {}),
    ...(app.university ? { school: app.university } : {}),
    ...(app.sport ? { sport: app.sport } : {}),
    ...(app.year ? { year: app.year } : {}),
    ...(app.instagram ? { instagram: app.instagram.replace(/^@/, "").toLowerCase() } : {}),
    applicationId: app.id,
    stripe: app.international ? "international" : "complete",
    // Absent means onboarding is done. An early member who finishes loses the field.
    onboarding: undefined,
  };
}

/** Apply roster fields to a member, skipping any field staff set by hand. */
export function mergeRoster(member: PortalMember, fields: RosterFields): PortalMember {
  const next: PortalMember = { ...member };
  for (const [key, value] of Object.entries(fields) as [keyof RosterFields, unknown][]) {
    if (member.edited.includes(key)) continue;
    (next as Record<string, unknown>)[key] = value;
  }
  return next;
}

const same = (a: PortalMember, b: PortalMember): boolean =>
  (["name", "campus", "school", "sport", "year", "instagram", "applicationId", "stripe", "profileId", "onboarding"] as const).every(
    (k) => a[k] === b[k],
  );

/**
 * Every application in one call: the accepted ones the roster is built from,
 * and those still in an early-invite stage, by application id.
 */
async function fetchRoster(
  baseUrl: string,
  apiKey: string,
): Promise<{ accepted: AcceptedApplication[]; inProgress: Map<number, InProgressApplication> }> {
  const res = await fetch(`${baseUrl}/api/applications/?status=all&limit=2000`, {
    headers: { "X-API-Key": apiKey },
  });
  if (!res.ok) throw new Error(`dashboard applications: HTTP ${res.status}`);
  const rows = ((await res.json()) as AcceptedApplication[]).filter(
    (r) => typeof r.email === "string" && r.email.includes("@"),
  );
  const inProgress = new Map<number, InProgressApplication>();
  for (const r of rows) {
    const stage = STAGE[r.status];
    if (stage && EARLY_INVITE_STAGES.includes(stage)) inProgress.set(r.id, { stage, international: r.international === true });
  }
  return { accepted: rows.filter((r) => r.status === "accepted"), inProgress };
}

export interface SyncResult {
  accepted: number;
  created: number;
  updated: number;
  /** waiting athletes released because auto-enable is on */
  enabled: number;
  noAccount: number;
  /** invites sent this run */
  invited: number;
  /** unfinished sign-ups cleared so their address can be used */
  cleared: number;
  /** a member already tied to a different application: left alone */
  conflicts: number;
  /** applications that threw; the rest of the run still finishes */
  failed: number;
  dryRun: boolean;
  /**
   * Dry run only: who has no account yet, to compare with the dashboard. It
   * goes back to whoever invoked the run and is never logged.
   */
  unmatched?: { applicationId: number; name: string }[];
}

/** A confirmation code lasts 24 hours, so an older unfinished sign-up can never finish. */
const UNFINISHED_AFTER_MS = 24 * 60 * 60 * 1000;

/** `dryRun` counts what would change and writes nothing (the pre-launch check). */
export async function syncRoster(
  apps: readonly AcceptedApplication[],
  opts: { now?: string; dryRun?: boolean; inProgress?: ReadonlyMap<number, InProgressApplication> } = {},
): Promise<SyncResult> {
  const now = opts.now ?? new Date().toISOString();
  const dryRun = opts.dryRun === true;
  const settings = await getSettings();
  const members = await listMembers();
  const byApp = new Map(members.filter((m) => m.applicationId !== undefined).map((m) => [m.applicationId!, m]));
  const byEmail = new Map(members.map((m) => [m.email.toLowerCase(), m]));
  const pending = new Map((await listPending()).map((p) => [p.applicationId, p]));
  const result: SyncResult = {
    accepted: apps.length,
    created: 0,
    updated: 0,
    enabled: 0,
    noAccount: 0,
    invited: 0,
    cleared: 0,
    conflicts: 0,
    failed: 0,
    dryRun,
  };
  /** applications that stay on the pending list after this run */
  const stillPending = new Set<number>();
  const at = new Date(now);

  /** Channels first, then the status: a failure leaves the row `ready`, and the next run redoes it all. */
  const release = async (member: PortalMember): Promise<void> => {
    const active: PortalMember = { ...member, status: "active", updatedAt: now };
    await syncChannelMemberships(active);
    await putMember(active);
    if (settings.welcomeEmail) await enqueue({ type: "welcome", sub: active.sub });
  };

  const noAccount = async (
    app: AcceptedApplication,
    fields: RosterFields,
    unfinished: readonly UnfinishedSignup[],
  ): Promise<void> => {
    result.noAccount++;
    stillPending.add(app.id);
    const row = {
      applicationId: app.id,
      email: app.email.trim().toLowerCase(),
      name: fields.name,
      ...(fields.campus ? { campus: fields.campus } : {}),
      ...(fields.school ? { school: fields.school } : {}),
      ...(fields.sport ? { sport: fields.sport } : {}),
      firstSeenAt: now,
    };
    const known = pending.get(app.id);
    // An early row that reached accepted is rewritten too: it loses its stage.
    const changed =
      !known ||
      (["email", "name", "campus", "school", "sport"] as const).some(
        (k) => known[k] !== (row as Record<string, unknown>)[k],
      ) ||
      known.early !== undefined ||
      known.stage !== undefined ||
      known.international !== undefined;
    const stale = unfinished.filter((s) => at.getTime() - s.createdAt.getTime() >= UNFINISHED_AFTER_MS);
    // Once per person, but keep trying daily until one really goes out.
    const due =
      settings.welcomeEmail &&
      !known?.sentAt &&
      (!known?.invitedAt || at.getTime() - Date.parse(known.invitedAt) >= INVITE_COOLDOWN_MS);
    if (dryRun) {
      (result.unmatched ??= []).push({ applicationId: app.id, name: fields.name });
      result.cleared += stale.length;
      if (due) result.invited++;
      return;
    }
    if (changed) await savePending(row);
    if (stale.length > 0) {
      await deleteUnfinished(stale);
      result.cleared += stale.length;
    }
    if (due && (await claimInvite(app.id, at))) {
      try {
        await enqueueOrThrow({ type: "invite", applicationId: app.id });
      } catch (err) {
        await releaseInvite(app.id, at);
        throw err;
      }
      result.invited++;
    }
  };

  const syncOne = async (app: AcceptedApplication): Promise<void> => {
    const fields = rosterFields(app);
    let existing = byApp.get(app.id) ?? byEmail.get(app.email.toLowerCase());
    let account: Awaited<ReturnType<typeof lookupEmail>>["account"];
    if (!existing) {
      const found = await lookupEmail(app.email);
      account = found.account;
      if (!account) return noAccount(app, fields, found.unfinished);
      existing = await getMember(account.sub);
    }

    if (existing) {
      // A row tied to one application is never rewritten by another.
      if (existing.applicationId !== undefined && existing.applicationId !== app.id) {
        console.warn("portal-roster-sync: member already linked", existing.sub, existing.applicationId, app.id);
        result.conflicts++;
        stillPending.add(app.id);
        return;
      }
      // Staff and guests who also applied keep their role; only the link is recorded.
      if (existing.role !== "athlete") {
        if (existing.applicationId !== app.id) {
          if (!dryRun) await putMember({ ...existing, applicationId: app.id, updatedAt: now });
          result.updated++;
        }
        return;
      }
      let next = mergeRoster(existing, fields);
      if (!next.profileId && next.instagram) {
        const profileId = await findProfileIdByHandle(next.instagram);
        if (profileId) next = { ...next, profileId };
      }
      // Only `ready` moves on its own. A disabled athlete stays disabled.
      if (settings.autoEnableAthletes && existing.status === "ready") {
        if (!dryRun) await release(next);
        result.enabled++;
        return;
      }
      if (!same(existing, next)) {
        if (!dryRun) {
          await putMember({ ...next, updatedAt: now });
          if (next.status === "active" && (existing.campus !== next.campus || existing.sport !== next.sport)) {
            await syncChannelMemberships(next);
          }
        }
        result.updated++;
      }
      return;
    }

    const profileId = fields.instagram ? await findProfileIdByHandle(fields.instagram) : undefined;
    const member = PortalMemberSchema.parse({
      sub: account!.sub,
      email: account!.email,
      ...fields,
      ...(profileId ? { profileId } : {}),
      role: "athlete",
      status: "ready",
      desks: [],
      edited: [],
      createdAt: now,
    });
    if (dryRun) {
      result.created++;
      return;
    }
    if (!(await createMember(member))) return;
    result.created++;
    if (settings.autoEnableAthletes) await release(member);
  };

  for (const app of apps) {
    try {
      await syncOne(app);
    } catch (err) {
      // One bad row must not stop everyone behind it. Keep its pending row too.
      result.failed++;
      stillPending.add(app.id);
      console.error("portal-roster-sync: application failed", app.id, err);
    }
  }

  // Early invites that joined: their stage and Stripe state follow onboarding.
  const inProgress = opts.inProgress ?? new Map<number, InProgressApplication>();
  for (const member of members) {
    if (member.role !== "athlete" || member.applicationId === undefined) continue;
    const app = inProgress.get(member.applicationId);
    if (!app) continue;
    const stripe = member.edited.includes("stripe") ? member.stripe : stripeForStage(app.stage, app.international);
    if (member.onboarding === app.stage && member.stripe === stripe) continue;
    try {
      if (!dryRun) await putMember({ ...member, onboarding: app.stage, ...(stripe ? { stripe } : {}), updatedAt: now });
      result.updated++;
    } catch (err) {
      result.failed++;
      console.error("portal-roster-sync: onboarding update failed", member.applicationId, err);
    }
  }

  // Everyone else on the list now has an account, or is no longer accepted.
  // An early invite stays while its application is still in onboarding.
  // An empty roster is more likely a bad response than a real answer.
  if (!dryRun && apps.length > 0) {
    for (const [id, row] of pending) {
      if (stillPending.has(id)) continue;
      const app = row.early ? inProgress.get(id) : undefined;
      if (!app) {
        await deletePending(id);
        continue;
      }
      if (row.stage !== app.stage) {
        const { invitedAt: _invitedAt, ...rest } = row;
        await savePending({ ...rest, stage: app.stage, ...(app.international ? { international: true } : { international: undefined }) });
      }
    }
  }
  return result;
}

/**
 * Scheduled with no payload. Invoke with {"dryRun": true} to count without
 * writing; the response then also lists who has no account yet.
 */
export const handler = async (event?: { dryRun?: boolean }): Promise<SyncResult> => {
  const baseUrl = process.env.DASHBOARD_API_URL;
  const keyParam = process.env.DASHBOARD_API_KEY_PARAM;
  if (!baseUrl || !keyParam) throw new Error("DASHBOARD_API_URL / DASHBOARD_API_KEY_PARAM unset");
  const { accepted: apps, inProgress } = await fetchRoster(baseUrl, await dashboardApiKey(keyParam));
  const result = await syncRoster(apps, { dryRun: event?.dryRun === true, inProgress });
  // Counts only: names stay out of the logs.
  const { unmatched: _names, ...counts } = result;
  console.log("portal-roster-sync", JSON.stringify(counts));
  // Every step is safe to repeat, and the failed run has to show on the Errors metric.
  if (result.failed > 0) throw new Error(`${result.failed} of ${result.accepted} applications failed`);
  return result;
};
