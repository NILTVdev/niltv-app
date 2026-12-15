import { describe, expect, it } from "vitest";
import { choicesFromMetadata, normalizePhone } from "./consents";

const now = new Date("2026-12-15T21:00:00.000Z");

describe("choicesFromMetadata", () => {
  it("records each opt-in on its own", () => {
    expect(
      choicesFromMetadata(
        { consentVersion: "2026-12-15", consentSource: "portal", consentEmail: "true", consentSms: "false", consentPartner: "true" },
        now,
      ),
    ).toEqual({
      consents: { email: true, sms: false, partner: true, source: "portal", version: "2026-12-15", at: "2026-12-15T21:00:00.000Z" },
    });
  });

  it("keeps the phone number only with the texts opt-in", () => {
    const out = choicesFromMetadata(
      { consentVersion: "2026-12-15", consentSource: "web", consentSms: "true", phone: "(919) 555-0134" },
      now,
    );
    expect(out.phone).toBe("+19195550134");
    expect(out.consents?.sms).toBe(true);
    expect(choicesFromMetadata({ consentVersion: "v", consentSource: "web", phone: "9195550134" }, now).phone).toBeUndefined();
  });

  it("does not record texts without a usable number", () => {
    const out = choicesFromMetadata({ consentVersion: "v", consentSource: "web", consentSms: "true", phone: "12" }, now);
    expect(out.consents?.sms).toBe(false);
    expect(out.phone).toBeUndefined();
  });

  it("records nothing without a wording version or a known source", () => {
    expect(choicesFromMetadata(undefined, now)).toEqual({});
    expect(choicesFromMetadata({ consentEmail: "true", consentSource: "web" }, now)).toEqual({});
    expect(choicesFromMetadata({ consentVersion: "v", consentSource: "fax", consentEmail: "true" }, now)).toEqual({});
  });

  it("treats anything but \"true\" as not ticked", () => {
    const out = choicesFromMetadata({ consentVersion: "v", consentSource: "web", consentEmail: "yes", consentPartner: "1" }, now);
    expect(out.consents).toMatchObject({ email: false, partner: false });
  });
});

describe("normalizePhone", () => {
  it("formats US numbers and keeps international ones", () => {
    expect(normalizePhone("919-555-0134")).toBe("+19195550134");
    expect(normalizePhone("1 919 555 0134")).toBe("+19195550134");
    expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
  });

  it("refuses what cannot be a number", () => {
    expect(normalizePhone("")).toBeUndefined();
    expect(normalizePhone("555-0134")).toBeUndefined();
    expect(normalizePhone("+12")).toBeUndefined();
  });
});
