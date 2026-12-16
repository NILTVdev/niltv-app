/**
 * First portal sign-in for someone who is not a member yet. Two ways in, both
 * matched on the account's verified email:
 *
 * - a member invite (staff added them before they had an account): they
 *   join with the role and details staff gave, active at once;
 * - a pending athlete (accepted, no account at the last roster sync): they
 *   join as the sync would make them, `ready` until auto-enable is on, so
 *   they do not wait up to 30 minutes for the next run.
 *
 * Anyone else stays out (403 NOT_MEMBER).
 */
import { type PortalMember, PortalMember as PortalMemberSchema, firstSafeName, isStaffRole, stripeForStage } from "@niltv/types";
import { audit } from "./audit";
import { nameFromEmail } from "./accounts";
import { syncChannelMemberships } from "./conversations";
import { deleteInvite, getInvite } from "./invites";
import { createMember, getMember, getSettings } from "./members";
import { enqueue } from "./notify";
import { deletePending, listPending } from "./pending";

export interface SignedInAccount {
  sub: string;
  email: string;
  /** from the token's `name` claim */
  name?: string;
}

/** The member this sign-in creates, or undefined when there is nothing to join. */
export async function joinOnFirstSignIn(account: SignedInAccount, now: Date = new Date()): Promise<PortalMember | undefined> {
  const email = account.email.trim().toLowerCase();
  const at = now.toISOString();

  const invite = await getInvite(email);
  if (invite) {
    const member = PortalMemberSchema.parse({
      sub: account.sub,
      email,
      name: firstSafeName([invite.name, account.name, nameFromEmail(email)]),
      role: invite.role,
      status: "active",
      desks: isStaffRole(invite.role) ? invite.desks : [],
      ...(invite.note ? { note: invite.note } : {}),
      ...(invite.role === "athlete" && invite.campus ? { campus: invite.campus } : {}),
      ...(invite.role === "athlete" && invite.sport ? { sport: invite.sport } : {}),
      edited: [...(invite.name ? ["name"] : []), ...(invite.campus ? ["campus"] : []), ...(invite.sport ? ["sport"] : [])],
      createdAt: at,
    });
    // Two first requests at once: the second finds the row the first wrote.
    if (!(await createMember(member))) return getMember(account.sub);
    await deleteInvite(email);
    audit(invite.invitedBySub, "member.invite.accept", member.sub, { after: member });
    await syncChannelMemberships(member);
    if ((await getSettings()).welcomeEmail) await enqueue({ type: "welcome", sub: member.sub });
    return member;
  }

  const pending = (await listPending()).find((p) => p.email.trim().toLowerCase() === email);
  if (pending) {
    const settings = await getSettings();
    const member = PortalMemberSchema.parse({
      sub: account.sub,
      email,
      name: firstSafeName([pending.name, account.name, nameFromEmail(email)]),
      role: "athlete",
      status: settings.autoEnableAthletes ? "active" : "ready",
      desks: [],
      applicationId: pending.applicationId,
      // An early invite joins mid-onboarding; Home asks them to finish. The
      // roster sync keeps both fields current from then on.
      ...(pending.early && pending.stage ? { onboarding: pending.stage, stripe: stripeForStage(pending.stage, pending.international === true) } : {}),
      ...(pending.campus ? { campus: pending.campus } : {}),
      ...(pending.school ? { school: pending.school } : {}),
      ...(pending.sport ? { sport: pending.sport } : {}),
      edited: [],
      createdAt: at,
    });
    if (!(await createMember(member))) return getMember(account.sub);
    await deletePending(pending.applicationId);
    audit(account.sub, "member.join.pending", member.sub, { after: member });
    if (member.status === "active") {
      await syncChannelMemberships(member);
      if (settings.welcomeEmail) await enqueue({ type: "welcome", sub: member.sub });
    }
    return member;
  }
  return undefined;
}
