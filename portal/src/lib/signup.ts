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

/** Today minus `years`, as YYYY-MM-DD: the latest birthdate the form accepts. */
export function latestBirthdate(years: number, now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getFullYear() - years, now.getMonth(), now.getDate()));
  return d.toISOString().slice(0, 10);
}
