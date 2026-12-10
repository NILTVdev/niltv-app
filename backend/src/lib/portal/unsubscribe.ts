/**
 * Unsubscribe links for portal activity email.
 *
 * A link names the member's sub and carries an HMAC of it, so it works with no
 * sign-in and nobody can make one for another member. The key is a Secrets
 * Manager secret the portal stack generates; its ARN arrives as
 * UNSUBSCRIBE_SECRET_ARN. Without it (tests, a stack that predates it) no
 * link is made and the email goes out as before.
 *
 * Two links per email:
 *   - the List-Unsubscribe header points at the API, because mail clients
 *     POST to it directly (RFC 8058 one-click)
 *   - the footer link opens portal.niltv.com/unsubscribe, which asks first,
 *     so a link scanner that follows every URL unsubscribes nobody
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

let keyPromise: Promise<string | undefined> | undefined;

/** The HMAC key, read once per container. Undefined when not configured or unreadable. */
export function unsubscribeKey(): Promise<string | undefined> {
  const arn = process.env.UNSUBSCRIBE_SECRET_ARN;
  if (!arn) return Promise.resolve(undefined);
  keyPromise ??= new SecretsManagerClient({})
    .send(new GetSecretValueCommand({ SecretId: arn }))
    .then((res) => res.SecretString || undefined)
    .catch((err: unknown) => {
      console.error("portal: unsubscribe key unreadable", err);
      keyPromise = undefined; // try again on the next email
      return undefined;
    });
  return keyPromise;
}

/** Test hook: forget the cached key. */
export function resetUnsubscribeKey(): void {
  keyPromise = undefined;
}

export function unsubscribeToken(key: string, sub: string): string {
  return createHmac("sha256", key).update(`unsubscribe:${sub}`).digest("base64url");
}

export function validUnsubscribeToken(key: string, sub: string, token: string): boolean {
  const want = Buffer.from(unsubscribeToken(key, sub));
  const got = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

export interface UnsubscribeLinks {
  /** List-Unsubscribe target: the API route, POSTed by the mail client */
  oneClick: string;
  /** footer link: the portal page that asks before it turns email off */
  page: string;
}

/** Both links for one member, or undefined when unsubscribe is not set up. */
export async function unsubscribeLinks(sub: string): Promise<UnsubscribeLinks | undefined> {
  const api = process.env.UNSUBSCRIBE_API_URL;
  const key = await unsubscribeKey();
  if (!api || !key) return undefined;
  const query = `u=${encodeURIComponent(sub)}&t=${unsubscribeToken(key, sub)}`;
  const portal = (process.env.PORTAL_URL ?? "https://portal.niltv.com").replace(/\/$/, "");
  return { oneClick: `${api.replace(/\/$/, "")}/v1/unsubscribe?${query}`, page: `${portal}/unsubscribe?${query}` };
}
