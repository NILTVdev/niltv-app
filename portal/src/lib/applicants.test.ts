import type { PortalApplicant } from "@niltv/types";
import { describe, expect, it } from "vitest";
import { applicantSteps, canInvite, inviteSummary, nextStep, onboardingReminder, standing } from "./applicants";

const a = (over: Partial<PortalApplicant> = {}): PortalApplicant => ({
  applicationId: 7,
  name: "Jordan Miles",
  email: "jordan.miles@example.edu",
  stage: "accepted",
  international: false,
  hasAccount: true,
  ...over,
});

const states = (x: PortalApplicant) => Object.fromEntries(applicantSteps(x).map((s) => [s.key, s.state]));

describe("applicantSteps", () => {
  it("marks every step done for an active member", () => {
    expect(states(a({ memberStatus: "active", memberSub: "u-1" }))).toEqual({
      account: "done",
      approved: "done",
      agreement: "done",
      stripe: "done",
      portal: "done",
    });
  });

  it("shows nothing done on a fresh application", () => {
    expect(states(a({ stage: "applied", hasAccount: false }))).toEqual({
      account: "todo",
      approved: "todo",
      agreement: "todo",
      stripe: "todo",
      portal: "todo",
    });
  });

  it("skips Stripe for international athletes", () => {
    expect(states(a({ stage: "signed", international: true })).stripe).toBe("skipped");
  });

  it("counts the agreement as signed from signed onward", () => {
    expect(states(a({ stage: "agreement_sent" })).agreement).toBe("todo");
    expect(states(a({ stage: "stripe_pending" })).agreement).toBe("done");
  });
});

describe("standing", () => {
  it("is ready only when accepted with a waiting member row", () => {
    expect(standing(a({ memberStatus: "ready", memberSub: "u-1" }))).toBe("ready");
  });
  it("waits on the sync when accepted with an account and no member yet", () => {
    expect(standing(a())).toBe("syncing");
  });
  it("needs an account when accepted with none", () => {
    expect(standing(a({ hasAccount: false }))).toBe("account");
  });
  it("is onboarding before accepted, whatever the account", () => {
    expect(standing(a({ stage: "signed", hasAccount: true }))).toBe("onboarding");
    expect(standing(a({ stage: "signed", hasAccount: false }))).toBe("onboarding");
  });
  it("follows the member status once in the portal", () => {
    expect(standing(a({ memberStatus: "active" }))).toBe("active");
    expect(standing(a({ memberStatus: "disabled" }))).toBe("disabled");
  });
});

describe("nextStep", () => {
  it("names what onboarding is waiting on", () => {
    expect(nextStep(a({ stage: "applied" }))).toMatch(/staff review/);
    expect(nextStep(a({ stage: "agreement_sent" }))).toMatch(/agreement/);
    expect(nextStep(a({ stage: "stripe_pending" }))).toMatch(/Stripe/);
    expect(nextStep(a({ stage: "signed", international: true }))).toMatch(/accept/);
  });
});

describe("canInvite", () => {
  it("offers an invite from approval on, before the agreement or Stripe is done", () => {
    expect(canInvite(a({ stage: "applied", hasAccount: false }))).toBe(false);
    for (const stage of ["approved", "agreement_sent", "signed", "stripe_pending"] as const) {
      expect(canInvite(a({ stage, hasAccount: false }))).toBe(true);
      expect(canInvite(a({ stage, hasAccount: true }))).toBe(true);
    }
  });

  it("skips members, and accepted athletes the sync is about to add", () => {
    expect(canInvite(a({ stage: "signed", memberSub: "u-1", memberStatus: "active" }))).toBe(false);
    expect(canInvite(a({ stage: "accepted", hasAccount: true }))).toBe(false);
    expect(canInvite(a({ stage: "accepted", hasAccount: false }))).toBe(true);
  });
});

describe("an early invite", () => {
  it("waiting for approval is ready, whatever onboarding says", () => {
    expect(standing(a({ stage: "signed", memberSub: "u-1", memberStatus: "ready" }))).toBe("ready");
  });
});

describe("inviteSummary", () => {
  it("counts each outcome in plain words", () => {
    expect(
      inviteSummary([{ outcome: "sent" }, { outcome: "sent" }, { outcome: "wait" }, { outcome: "member" }, { outcome: "failed" }]),
    ).toBe("Sent 2 invites. 1 person was already invited in the last day. 1 person is already in the portal. 1 invite did not go out. Try again.");
    expect(inviteSummary([{ outcome: "sent" }])).toBe("Sent 1 invite.");
    expect(inviteSummary([])).toBe("Nothing to send.");
  });
});

describe("onboardingReminder", () => {
  it("says what is left for each early stage", () => {
    expect(onboardingReminder("agreement_sent", false)).toContain("DocuSign");
    expect(onboardingReminder("signed", false)).toContain("Stripe");
    expect(onboardingReminder("signed", true)).not.toContain("Stripe");
    expect(onboardingReminder("stripe_pending", false)).toContain("Stripe");
  });

  it("is quiet once onboarding is done", () => {
    expect(onboardingReminder(undefined, false)).toBeUndefined();
    expect(onboardingReminder("accepted", false)).toBeUndefined();
  });
});
