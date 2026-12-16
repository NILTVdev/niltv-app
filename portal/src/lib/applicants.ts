/** Pure helpers for the applicant list on Athletes: the steps, where each applicant stands, and the filters. */
import type { ApplicantInviteOutcome, ApplicantStage, PortalApplicant } from "@niltv/types";

const ORDER: ApplicantStage[] = ["applied", "approved", "agreement_sent", "signed", "stripe_pending", "accepted"];
const atLeast = (stage: ApplicantStage, min: ApplicantStage): boolean => ORDER.indexOf(stage) >= ORDER.indexOf(min);

export type StepState = "done" | "todo" | "skipped";

export interface Step {
  key: "account" | "approved" | "agreement" | "stripe" | "portal";
  label: string;
  state: StepState;
}

/** The five things an athlete needs before portal access, in order. */
export function applicantSteps(a: PortalApplicant): Step[] {
  const stripe: StepState = a.stage === "accepted" ? "done" : a.international ? "skipped" : "todo";
  return [
    { key: "account", label: "niltv.com account", state: a.hasAccount ? "done" : "todo" },
    { key: "approved", label: "Application approved", state: atLeast(a.stage, "approved") ? "done" : "todo" },
    { key: "agreement", label: "Agreement signed", state: atLeast(a.stage, "signed") ? "done" : "todo" },
    { key: "stripe", label: a.international ? "Stripe (not needed)" : "Stripe set up", state: stripe },
    { key: "portal", label: "Portal access", state: a.memberStatus === "active" ? "done" : "todo" },
  ];
}

/**
 * Where the applicant stands, as one filterable state.
 * - ready: waiting for an admin to approve (every step done, or invited early)
 * - syncing: accepted with an account; the roster sync adds them within 30 minutes
 * - account: accepted, but no niltv.com account on the application email
 * - onboarding: still in staff review, the agreement or Stripe (the dashboard's steps)
 * - active / disabled: already a portal member
 */
export type Standing = "ready" | "syncing" | "account" | "onboarding" | "active" | "disabled";

export function standing(a: PortalApplicant): Standing {
  if (a.memberStatus === "active") return "active";
  if (a.memberStatus === "disabled") return "disabled";
  // An early invite who joined while auto-enable was off still needs approving.
  if (a.memberStatus === "ready") return "ready";
  if (a.stage !== "accepted") return "onboarding";
  return a.hasAccount ? "syncing" : "account";
}

/** What the onboarding athlete is waiting on, in the team's words. */
export function nextStep(a: PortalApplicant): string {
  switch (a.stage) {
    case "applied":
      return "Waiting for staff review in the dashboard";
    case "approved":
    case "agreement_sent":
      return "Waiting on the signed agreement";
    case "signed":
    case "stripe_pending":
      return a.international ? "Waiting on the dashboard to accept" : "Waiting on Stripe setup";
    case "accepted":
      return "";
  }
}

/**
 * Whether an admin may email this applicant the create-account invite.
 * Any reviewed application qualifies, also before the agreement or Stripe
 * is done. An accepted athlete who already has an account joins on the
 * next roster sync, so there is nothing to send.
 */
export function canInvite(a: PortalApplicant): boolean {
  if (a.memberSub || a.stage === "applied") return false;
  return !(a.stage === "accepted" && a.hasAccount);
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** One line for the toast after a batch of invites. */
export function inviteSummary(results: readonly { outcome: ApplicantInviteOutcome }[]): string {
  const n = (o: ApplicantInviteOutcome) => results.filter((r) => r.outcome === o).length;
  const parts = [
    n("sent") ? `Sent ${count(n("sent"), "invite", "invites")}.` : "",
    n("wait") ? `${count(n("wait"), "person was", "people were")} already invited in the last day.` : "",
    n("member") ? `${count(n("member"), "person is", "people are")} already in the portal.` : "",
    n("ineligible") ? `${count(n("ineligible"), "application is", "applications are")} not ready for an invite.` : "",
    n("failed") ? `${count(n("failed"), "invite", "invites")} did not go out. Try again.` : "",
  ].filter(Boolean);
  return parts.join(" ") || "Nothing to send.";
}

export const STANDING_LABEL: Record<Standing, string> = {
  ready: "Ready to approve",
  syncing: "Joining the list",
  account: "Needs a niltv.com account",
  onboarding: "In onboarding",
  active: "In the portal",
  disabled: "Access off",
};

/**
 * The Home reminder for an athlete invited before onboarding was done: what
 * is left, in their words. Nothing once onboarding is accepted. The steps
 * happen by email (DocuSign, then a Stripe link), so the text points there.
 */
export function onboardingReminder(stage: ApplicantStage | undefined, international: boolean): string | undefined {
  switch (stage) {
    case "approved":
      return "Your athlete agreement is on its way. Sign it from the DocuSign email when it arrives.";
    case "agreement_sent":
      return "Your athlete agreement is waiting. Sign it from the DocuSign email we sent you.";
    case "signed":
      return international
        ? "Your agreement is signed. The team is finishing your setup."
        : "Your agreement is signed. Next, set up payouts with the Stripe link we emailed you.";
    case "stripe_pending":
      return "Your payout setup is not finished. Open the Stripe link we emailed you to complete it.";
    default:
      return undefined;
  }
}
