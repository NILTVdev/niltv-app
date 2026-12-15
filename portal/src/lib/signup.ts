/**
 * Portal and niltv.com share one account. Invite emails send people to
 * niltv.com to make it, and niltv.com sends them back here once it exists
 * (?from=niltv&email=...). The portal's own Create account form opens only
 * from an invite link that names the address (/create-account?email=...).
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

/** Back from niltv.com sign-up: sign-in opens with the address filled in. */
export function returnFromSite(search: string): { back: boolean; email: string } {
  const params = new URLSearchParams(search);
  const back = params.get("from") === "niltv";
  return { back, email: back ? (params.get("email") ?? "").trim().slice(0, 254) : "" };
}

/** Today minus `years`, as YYYY-MM-DD: the latest birthdate the form accepts. */
export function latestBirthdate(years: number, now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getFullYear() - years, now.getMonth(), now.getDate()));
  return d.toISOString().slice(0, 10);
}
