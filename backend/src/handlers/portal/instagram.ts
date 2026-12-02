/**
 * Instagram connect (portal API). Off until Settings turns it on; see
 * lib/portal/instagram.ts for the flow and the rules on tokens.
 *
 *   GET  /v1/instagram               may I connect, and my connection
 *   POST /v1/instagram/start         a one-time state and the Meta login URL
 *   POST /v1/instagram/complete      trade the code from the redirect for a token
 *   POST /v1/instagram/disconnect    delete the token, the link and its daily summaries
 *   GET  /v1/instagram/connections   staff: every connected athlete
 */
import {
  InstagramCompleteRequest,
  InstagramConnectionsResponse,
  InstagramStartResponse,
  InstagramStatusResponse,
  PortalAck,
} from "@niltv/types";
import { can, conflictResult, denied } from "../../lib/portal/access";
import { audit } from "../../lib/portal/audit";
import {
  MetaError,
  assignedAccounts,
  authorizeUrl,
  clientBusinessId,
  consumeLoginState,
  encryptToken,
  exchangeCode,
  getLink,
  listLinks,
  metaApp,
  newLoginState,
  publicLink,
  putLink,
  redirectUri,
  removeLink,
  switchAllows,
} from "../../lib/portal/instagram";
import { getMembers, getSettings } from "../../lib/portal/members";
import { badRequest, ok, portalHandler } from "../../lib/portal/router";

const OFF = "Instagram connect is not open yet.";

export const handler = portalHandler({
  "GET /v1/instagram": async ({ caller }) => {
    if (!can(caller, "connectInstagram")) return denied();
    const [settings, link] = await Promise.all([getSettings(), getLink(caller.sub)]);
    const available = switchAllows(settings, caller.member) && (await metaApp()) !== undefined;
    return ok(InstagramStatusResponse.parse({ available, ...(link ? { connection: publicLink(link) } : {}) }));
  },

  "POST /v1/instagram/start": async ({ caller }) => {
    if (!can(caller, "connectInstagram")) return denied();
    const settings = await getSettings();
    const app = await metaApp();
    if (!switchAllows(settings, caller.member) || !app) return conflictResult("CONFLICT", OFF);
    const state = await newLoginState(caller.sub);
    return ok(InstagramStartResponse.parse({ url: authorizeUrl(app, state, redirectUri()) }));
  },

  "POST /v1/instagram/complete": async ({ caller, body }) => {
    if (!can(caller, "connectInstagram")) return denied();
    const req = body(InstagramCompleteRequest);
    if (!req) return badRequest();
    // The state is spent on any try, so a code can be traded once.
    if (!(await consumeLoginState(caller.sub, req.state))) {
      return badRequest("That Instagram login expired or was already used. Start again.");
    }
    const settings = await getSettings();
    const app = await metaApp();
    if (!switchAllows(settings, caller.member) || !app) return conflictResult("CONFLICT", OFF);

    let token: string;
    let expiresIn: number | undefined;
    let accounts;
    try {
      ({ token, expiresIn } = await exchangeCode(app, req.code, redirectUri()));
      accounts = await assignedAccounts(token);
    } catch (err) {
      if (!(err instanceof MetaError)) throw err;
      console.log(JSON.stringify({ portal: "instagram", step: "complete", sub: caller.sub, meta: err.message }));
      return badRequest("Instagram did not finish the connection. Try again.");
    }
    if (accounts.length === 0) {
      return badRequest(
        "No Instagram account was shared. Use a Creator or Business account, and pick it when Instagram asks.",
      );
    }
    const now = new Date();
    const [previous, businessId, tokenCipher] = await Promise.all([
      getLink(caller.sub),
      clientBusinessId(token),
      encryptToken(caller.sub, token),
    ]);
    await putLink({
      sub: caller.sub,
      accounts,
      status: "connected",
      connectedAt: now.toISOString(),
      ...(expiresIn ? { expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString() } : {}),
      tokenCipher,
      ...(businessId ? { clientBusinessId: businessId } : {}),
    });
    audit(caller.sub, previous ? "instagram.reconnect" : "instagram.connect", caller.sub, {
      after: { accounts: accounts.map((a) => a.username || a.id) },
    });
    const link = await getLink(caller.sub);
    return ok(InstagramStatusResponse.parse({ available: true, ...(link ? { connection: publicLink(link) } : {}) }));
  },

  // Works whatever the switch says: an athlete can always take their data back.
  "POST /v1/instagram/disconnect": async ({ caller }) => {
    if (!can(caller, "connectInstagram")) return denied();
    await removeLink(caller.sub);
    audit(caller.sub, "instagram.disconnect", caller.sub);
    return ok(PortalAck.parse({ status: "ok" }));
  },

  "GET /v1/instagram/connections": async ({ caller }) => {
    if (!can(caller, "viewInstagram")) return denied();
    const links = await listLinks();
    const members = await getMembers(links.map((l) => l.sub));
    const connections = links
      .map((l) => {
        const m = members.get(l.sub);
        return { ...publicLink(l), name: m?.name ?? "Former member", email: m?.email ?? "" };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return ok(InstagramConnectionsResponse.parse({ connections }));
  },
});
