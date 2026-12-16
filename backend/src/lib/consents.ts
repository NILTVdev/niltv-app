/**
 * Sign-up opt-ins. The niltv.com and portal sign-up forms send them as Cognito
 * ClientMetadata on the confirm call, and the post-confirmation trigger stores
 * them on USER#{sub}/META (handlers/cognito/post-confirmation.ts).
 *
 * ClientMetadata is string to string:
 *   consentVersion  the wording version the form showed (required to record anything)
 *   consentSource   "web" | "portal" | "app"
 *   consentEmail, consentSms, consentPartner   "true" when the box was ticked
 *   phone           the mobile number, only with consentSms
 *
 * Anything missing or malformed counts as not given. A texts opt-in with no
 * usable phone number is recorded as not given, because nobody can be texted.
 */
import { SignupConsents } from "@niltv/types";

export interface SignupChoices {
  consents?: SignupConsents;
  phone?: string;
}

/**
 * A phone number in E.164, or undefined. Ten US digits get +1; an 11-digit
 * number starting with 1 gets +; anything already starting with + keeps it.
 */
export function normalizePhone(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+")) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : undefined;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return undefined;
}

export function choicesFromMetadata(meta: Record<string, string> | undefined, now: Date): SignupChoices {
  const version = meta?.["consentVersion"]?.trim();
  if (!meta || !version) return {};
  const source = meta["consentSource"];
  const ticked = (key: string) => meta[key] === "true";
  const phone = ticked("consentSms") ? normalizePhone(meta["phone"]) : undefined;
  const parsed = SignupConsents.safeParse({
    email: ticked("consentEmail"),
    sms: phone !== undefined,
    partner: ticked("consentPartner"),
    source,
    version,
    at: now.toISOString(),
  });
  if (!parsed.success) return {};
  return phone ? { consents: parsed.data, phone } : { consents: parsed.data };
}
