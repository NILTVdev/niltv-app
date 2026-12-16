/**
 * Portal and niltv.com share one account. Invite emails link to the portal's
 * Create account form (/create-account?email=...), which opens only from such
 * a link and only for that address. Older niltv.com invite links forward here.
 */

export const CREATE_ACCOUNT_PATH = "/create-account";

/**
 * An invite link (/create-account?email=...) opens Create account for that
 * address only. Without an address it is just sign-in.
 */
export function inviteFromUrl(pathname: string, search: string): { create: boolean; email: string } {
  const onPath = pathname.replace(/\/+$/, "") === CREATE_ACCOUNT_PATH;
  const email = onPath ? (new URLSearchParams(search).get("email") ?? "").trim().toLowerCase().slice(0, 254) : "";
  const create = onPath && email.includes("@");
  return { create, email: create ? email : "" };
}

/**
 * The sign-up opt-ins. niltv.com shows the same words (niltv-web
 * assets/js/app.js, CONSENT_TEXT); change both together and bump
 * SIGNUP_CONSENT_VERSION in @niltv/types.
 */
export const CONSENT_TEXT = {
  email: "I agree to receive emails from NIL TV about competitions, content and updates.",
  sms: "I agree to receive texts from NIL TV about competitions, content and updates. Message and data rates may apply. Reply STOP to opt out.",
  partner:
    "I agree that NIL TV may send me offers and promotions from its brand partners, and may use my information to deliver relevant partner marketing.",
  note: "These are optional. You can create an account without them.",
} as const;

export interface ConsentChoices {
  email: boolean;
  sms: boolean;
  partner: boolean;
  phone: string;
}

export const NO_CONSENTS: ConsentChoices = { email: false, sms: false, partner: false, phone: "" };

/** Same rule as the server (backend lib/consents.ts normalizePhone). */
export function phoneLooksValid(raw: string): boolean {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+")) return digits.length >= 8 && digits.length <= 15;
  return digits.length === 10 || (digits.length === 11 && digits.startsWith("1"));
}

/** The opt-ins as Cognito ClientMetadata for the confirm call. */
export function consentMetadata(choices: ConsentChoices, version: string): Record<string, string> {
  return {
    consentVersion: version,
    consentSource: "portal",
    consentEmail: String(choices.email),
    consentSms: String(choices.sms),
    consentPartner: String(choices.partner),
    ...(choices.sms ? { phone: choices.phone.trim() } : {}),
  };
}

/** Today minus `years`, as YYYY-MM-DD: the latest birthdate the form accepts. */
export function latestBirthdate(years: number, now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getFullYear() - years, now.getMonth(), now.getDate()));
  return d.toISOString().slice(0, 10);
}
