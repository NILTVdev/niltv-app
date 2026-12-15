/**
 * Portal and niltv.com share one account. It can be made on either: the
 * portal's Create account form sends the same sign-up as niltv.com. Invite
 * emails send people to niltv.com, which sends them back here once the
 * account exists (?from=niltv&email=...).
 */

export const CREATE_ACCOUNT_PATH = "/create-account";

/**
 * An old invite link (/create-account?email=...) still lands somewhere useful:
 * the Create account form, with the address filled in.
 */
export function inviteFromUrl(pathname: string, search: string): { create: boolean; email: string } {
  const create = pathname.replace(/\/+$/, "") === CREATE_ACCOUNT_PATH;
  const email = create ? (new URLSearchParams(search).get("email") ?? "").trim() : "";
  return { create, email };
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
