/**
 * Instagram connect for athletes (Meta Unified Login).
 *
 * An athlete with an Instagram professional account logs in through a
 * Facebook Login for Business configuration. Meta sends the browser back to
 * /account with a code; the portal API trades it for a Business Integration
 * System User token, server side, with the Meta app secret. The token is
 * encrypted with the portal Instagram KMS key (encryption context = the
 * member's sub) and stored on USER#{sub} / IGLINK. Only the instagram and
 * instagram-pull functions can decrypt it.
 *
 * Rules:
 *   - Never log a token, the app secret, a code or a full Graph URL. Errors
 *     carry Meta's numeric code and type only.
 *   - Tokens go to Meta in the Authorization header, never the query string.
 *     The code exchange is the one call that needs the secret in its query
 *     (Meta's documented form); it is never logged.
 *   - Reads are counts only. No captions, comments or media files are stored.
 *
 * Meta app settings live in SSM per stage (see docs/portal.md). With any of
 * them missing, connect reads as unavailable.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { DeleteCommand, GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  type InstagramAccount,
  InstagramConnection,
  type InstagramPullSummary,
  type PortalMember,
  type PortalSettings,
} from "@niltv/types";
import {
  GSI1,
  INSTAGRAM_LINKS_GSI1PK,
  INSTAGRAM_PULL_SK_PREFIX,
  getDocClient,
  instagramLinkKey,
  instagramPullKey,
  instagramStateKey,
} from "../db";

const table = (): string => process.env.TABLE_NAME ?? "";

/** Graph API version for every call. Meta's Unified Login docs use v27.0. */
export const GRAPH_VERSION = "v27.0";
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

/* ── Meta app settings (SSM, cached per container) ─────────────────────────── */

export interface MetaApp {
  appId: string;
  configId: string;
  appSecret: string;
}

const MISSING_RETRY_MS = 5 * 60 * 1000;
let ssm: SSMClient | undefined;
const paramCache = new Map<string, { value: string | undefined; at: number }>();

async function param(name: string | undefined, decrypt: boolean): Promise<string | undefined> {
  if (!name) return undefined;
  const hit = paramCache.get(name);
  if (hit && (hit.value !== undefined || Date.now() - hit.at < MISSING_RETRY_MS)) return hit.value;
  let value: string | undefined;
  try {
    const out = await (ssm ??= new SSMClient({})).send(new GetParameterCommand({ Name: name, WithDecryption: decrypt }));
    value = out.Parameter?.Value?.trim() || undefined;
  } catch (err) {
    if ((err as { name?: string }).name !== "ParameterNotFound") throw err;
  }
  paramCache.set(name, { value, at: Date.now() });
  return value;
}

/** The Meta app, or undefined while this stage is not set up. */
export async function metaApp(): Promise<MetaApp | undefined> {
  const [appId, configId, appSecret] = await Promise.all([
    param(process.env.META_APP_ID_PARAM, false),
    param(process.env.META_CONFIG_ID_PARAM, false),
    param(process.env.META_APP_SECRET_PARAM, true),
  ]);
  return appId && configId && appSecret ? { appId, configId, appSecret } : undefined;
}

export const webhookVerifyToken = (): Promise<string | undefined> => param(process.env.META_WEBHOOK_TOKEN_PARAM, true);
export const appSecretOnly = (): Promise<string | undefined> => param(process.env.META_APP_SECRET_PARAM, true);

/* ── Who may connect ───────────────────────────────────────────────────────── */

/** The switch lets this member connect (Meta setup is checked separately). */
export function switchAllows(settings: PortalSettings, member: PortalMember): boolean {
  if (member.role !== "athlete") return false;
  if (settings.instagramConnect === "all") return true;
  if (settings.instagramConnect === "pilot") {
    const email = member.email.trim().toLowerCase();
    return settings.instagramPilotEmails.some((e) => e.trim().toLowerCase() === email);
  }
  return false;
}

/** Where Meta sends the browser back. Must match the configuration's redirect URL exactly. */
export const redirectUri = (portalUrl: string = process.env.PORTAL_URL ?? ""): string =>
  `${portalUrl.replace(/\/+$/, "")}/account`;

/** The Facebook Login for Business dialog for this login. */
export function authorizeUrl(app: Pick<MetaApp, "appId" | "configId">, state: string, redirect: string): string {
  const q = new URLSearchParams({
    client_id: app.appId,
    config_id: app.configId,
    redirect_uri: redirect,
    response_type: "code",
    // System user tokens need the code grant (Facebook Login for Business docs).
    override_default_response_type: "true",
    state,
  });
  return `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${q.toString()}`;
}

/* ── One-time login state ──────────────────────────────────────────────────── */

export const STATE_TTL_MS = 10 * 60 * 1000;

export async function newLoginState(sub: string, now = Date.now()): Promise<string> {
  const state = randomBytes(24).toString("base64url");
  await getDocClient().send(
    new PutCommand({
      TableName: table(),
      Item: { ...instagramStateKey(sub), state, expiresAt: new Date(now + STATE_TTL_MS).toISOString() },
    }),
  );
  return state;
}

/** True once for the state this member was given, within 10 minutes. The row is gone after any try. */
export async function consumeLoginState(sub: string, state: string, now = Date.now()): Promise<boolean> {
  const out = await getDocClient().send(
    new DeleteCommand({ TableName: table(), Key: instagramStateKey(sub), ReturnValues: "ALL_OLD" }),
  );
  const saved = out.Attributes as { state?: unknown; expiresAt?: unknown } | undefined;
  if (!saved || typeof saved.state !== "string" || typeof saved.expiresAt !== "string") return false;
  if (Date.parse(saved.expiresAt) < now) return false;
  const a = Buffer.from(saved.state);
  const b = Buffer.from(state);
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ── Graph calls ───────────────────────────────────────────────────────────── */

/** A Graph error with only what is safe to log: HTTP status, Meta code, subcode and type. */
export class MetaError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | undefined,
    readonly subcode: number | undefined,
    readonly type: string | undefined,
  ) {
    super(`Meta error ${code ?? "?"}${subcode ? `/${subcode}` : ""} (${type ?? "unknown"}, HTTP ${status})`);
    this.name = "MetaError";
  }
}

/** The token no longer works: the athlete removed the app, or moved the account to another portfolio. */
export const isRevoked = (err: unknown): boolean =>
  err instanceof MetaError && (err.code === 190 || err.code === 102 || (err.code === 10 && err.status === 403));

/** Meta is throttling the app: stop this run, try tomorrow. */
export const isThrottled = (err: unknown): boolean =>
  err instanceof MetaError && [4, 17, 32, 613].includes(err.code ?? -1);

type Fetch = typeof fetch;

async function readGraph(res: Response): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  const obj = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (!res.ok || obj["error"]) {
    const e = (obj["error"] ?? {}) as Record<string, unknown>;
    throw new MetaError(
      res.status,
      typeof e["code"] === "number" ? e["code"] : undefined,
      typeof e["error_subcode"] === "number" ? e["error_subcode"] : undefined,
      typeof e["type"] === "string" ? e["type"] : undefined,
    );
  }
  return obj;
}

/** GET a Graph path with the token in the Authorization header. */
export async function graphGet(
  path: string,
  token: string,
  params: Record<string, string> = {},
  doFetch: Fetch = fetch,
): Promise<Record<string, unknown>> {
  const q = new URLSearchParams(params).toString();
  const res = await doFetch(`${GRAPH}/${path.replace(/^\/+/, "")}${q ? `?${q}` : ""}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  return readGraph(res);
}

export interface ExchangedToken {
  token: string;
  /** seconds, when Meta gave one */
  expiresIn?: number;
}

/** Trade the login code for a Business Integration System User token. */
export async function exchangeCode(app: MetaApp, code: string, redirect: string, doFetch: Fetch = fetch): Promise<ExchangedToken> {
  const q = new URLSearchParams({ client_id: app.appId, client_secret: app.appSecret, redirect_uri: redirect, code });
  const res = await doFetch(`${GRAPH}/oauth/access_token?${q.toString()}`, { signal: AbortSignal.timeout(15_000) });
  const body = await readGraph(res);
  const token = body["access_token"];
  if (typeof token !== "string" || !token) throw new MetaError(res.status, undefined, undefined, "no_token");
  const expiresIn = typeof body["expires_in"] === "number" && body["expires_in"] > 0 ? body["expires_in"] : undefined;
  return { token, ...(expiresIn ? { expiresIn } : {}) };
}

/** The Instagram accounts this token covers (one token can cover several). */
export async function assignedAccounts(token: string, doFetch: Fetch = fetch): Promise<InstagramAccount[]> {
  const body = await graphGet("me/assigned_instagram_accounts", token, { fields: "id,username", limit: "25" }, doFetch);
  const data = Array.isArray(body["data"]) ? (body["data"] as Record<string, unknown>[]) : [];
  return data
    .filter((a) => typeof a["id"] === "string" && a["id"])
    .map((a) => ({ id: a["id"] as string, username: typeof a["username"] === "string" ? a["username"] : "" }));
}

/** The client business id Meta ties the token to (kept with the token, never shown). */
export async function clientBusinessId(token: string, doFetch: Fetch = fetch): Promise<string | undefined> {
  try {
    const body = await graphGet("me", token, { fields: "client_business_id" }, doFetch);
    return typeof body["client_business_id"] === "string" ? body["client_business_id"] : undefined;
  } catch {
    return undefined;
  }
}

/* ── Token encryption (KMS, context = the member) ──────────────────────────── */

let kms: KMSClient | undefined;
const context = (sub: string) => ({ purpose: "portal-instagram", sub });

export async function encryptToken(sub: string, token: string): Promise<string> {
  const keyId = process.env.INSTAGRAM_KEY_ID;
  if (!keyId) throw new Error("INSTAGRAM_KEY_ID is not set");
  const out = await (kms ??= new KMSClient({})).send(
    new EncryptCommand({ KeyId: keyId, Plaintext: Buffer.from(token, "utf8"), EncryptionContext: context(sub) }),
  );
  if (!out.CiphertextBlob) throw new Error("KMS returned no ciphertext");
  return Buffer.from(out.CiphertextBlob).toString("base64");
}

export async function decryptToken(sub: string, cipher: string): Promise<string> {
  const out = await (kms ??= new KMSClient({})).send(
    new DecryptCommand({
      CiphertextBlob: Buffer.from(cipher, "base64"),
      EncryptionContext: context(sub),
      ...(process.env.INSTAGRAM_KEY_ID ? { KeyId: process.env.INSTAGRAM_KEY_ID } : {}),
    }),
  );
  if (!out.Plaintext) throw new Error("KMS returned no plaintext");
  return Buffer.from(out.Plaintext).toString("utf8");
}

/* ── Link rows ─────────────────────────────────────────────────────────────── */

export interface LinkRow extends InstagramConnection {
  tokenCipher: string;
  clientBusinessId?: string;
}

const KEY_FIELDS = new Set(["PK", "SK", "GSI1PK", "GSI1SK"]);

export function parseLink(item: Record<string, unknown> | undefined): LinkRow | undefined {
  if (!item || typeof item["tokenCipher"] !== "string") return undefined;
  const fields = Object.fromEntries(Object.entries(item).filter(([k]) => !KEY_FIELDS.has(k)));
  const parsed = InstagramConnection.safeParse(fields);
  if (!parsed.success) {
    console.warn("portal: unreadable instagram link", item["PK"], parsed.error.issues[0]);
    return undefined;
  }
  return {
    ...parsed.data,
    tokenCipher: item["tokenCipher"],
    ...(typeof item["clientBusinessId"] === "string" ? { clientBusinessId: item["clientBusinessId"] } : {}),
  };
}

/** The row without the token, for the API. */
export const publicLink = (link: LinkRow): InstagramConnection => {
  const { tokenCipher: _t, clientBusinessId: _c, ...rest } = link;
  return InstagramConnection.parse(rest);
};

export async function getLink(sub: string): Promise<LinkRow | undefined> {
  const out = await getDocClient().send(new GetCommand({ TableName: table(), Key: instagramLinkKey(sub) }));
  return parseLink(out.Item);
}

export async function putLink(link: LinkRow): Promise<void> {
  await getDocClient().send(
    new PutCommand({
      TableName: table(),
      Item: { ...instagramLinkKey(link.sub), GSI1PK: INSTAGRAM_LINKS_GSI1PK, GSI1SK: link.sub, ...link },
    }),
  );
}

export async function listLinks(): Promise<LinkRow[]> {
  const rows: LinkRow[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const out = await getDocClient().send(
      new QueryCommand({
        TableName: table(),
        IndexName: GSI1,
        KeyConditionExpression: "GSI1PK = :pk",
        ExpressionAttributeValues: { ":pk": INSTAGRAM_LINKS_GSI1PK },
        ExclusiveStartKey: start,
      }),
    );
    for (const item of out.Items ?? []) {
      const link = parseLink(item);
      if (link) rows.push(link);
    }
    start = out.LastEvaluatedKey;
  } while (start);
  return rows;
}

/** Pull summary rows for one member, oldest first. */
async function pullDays(sub: string): Promise<string[]> {
  const days: string[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const out = await getDocClient().send(
      new QueryCommand({
        TableName: table(),
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": `USER#${sub}`, ":sk": INSTAGRAM_PULL_SK_PREFIX },
        ProjectionExpression: "SK",
        ExclusiveStartKey: start,
      }),
    );
    for (const item of out.Items ?? []) days.push(String(item["SK"]).slice(INSTAGRAM_PULL_SK_PREFIX.length));
    start = out.LastEvaluatedKey;
  } while (start);
  return days;
}

export const KEEP_PULL_DAYS = 30;

/** Days older than the keep window (yyyy-mm-dd compares as text). */
export function daysToDrop(days: readonly string[], today: string, keep = KEEP_PULL_DAYS): string[] {
  const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - keep * 86_400_000).toISOString().slice(0, 10);
  return days.filter((d) => d < cutoff);
}

export async function savePull(sub: string, day: string, at: string, summary: InstagramPullSummary[]): Promise<void> {
  await getDocClient().send(
    new PutCommand({ TableName: table(), Item: { ...instagramPullKey(sub, day), sub, at, summary } }),
  );
  for (const old of daysToDrop(await pullDays(sub), day)) {
    await getDocClient().send(new DeleteCommand({ TableName: table(), Key: instagramPullKey(sub, old) }));
  }
}

/** Disconnect: the token, the link and every daily summary go. */
export async function removeLink(sub: string): Promise<void> {
  await getDocClient().send(new DeleteCommand({ TableName: table(), Key: instagramLinkKey(sub) }));
  for (const day of await pullDays(sub)) {
    await getDocClient().send(new DeleteCommand({ TableName: table(), Key: instagramPullKey(sub, day) }));
  }
}

/* ── One read of one account ───────────────────────────────────────────────── */

const MEDIA_FIELDS = "id,media_type,media_product_type,timestamp,like_count,comments_count,media_url";
const INSIGHT_METRICS = "reach,saved,shares,views,total_interactions";
/** Posts per read that also get an insights call. */
export const INSIGHTS_PER_READ = 10;

export interface MediaRow {
  id: string;
  media_type?: string;
  like_count?: number;
  media_url?: string;
}

/** Count what came back. Pure, so the pilot questions have tests. */
export function summarize(
  account: InstagramAccount,
  profile: { followers_count?: unknown; media_count?: unknown; username?: unknown },
  media: readonly MediaRow[],
  audioFilled: number | null,
  insightsTried: number,
  insightsOk: number,
): InstagramPullSummary {
  const videos = media.filter((m) => m.media_type === "VIDEO");
  const n = (v: unknown) => (typeof v === "number" && v >= 0 ? Math.floor(v) : undefined);
  const followers = n(profile.followers_count);
  const mediaCount = n(profile.media_count);
  return {
    accountId: account.id,
    username: typeof profile.username === "string" ? profile.username : account.username,
    ...(followers !== undefined ? { followers } : {}),
    ...(mediaCount !== undefined ? { mediaCount } : {}),
    mediaRead: media.length,
    likesVisible: media.filter((m) => typeof m.like_count === "number").length,
    videos: videos.length,
    videosWithFile: videos.filter((m) => typeof m.media_url === "string" && m.media_url.length > 0).length,
    audioTypeFilled: audioFilled,
    insightsTried,
    insightsOk,
  };
}

/** Read one account: profile counts, the latest page of posts, and insights on the newest few. */
export async function readAccount(account: InstagramAccount, token: string, doFetch: Fetch = fetch): Promise<InstagramPullSummary> {
  const profile = await graphGet(account.id, token, { fields: "username,followers_count,media_count" }, doFetch);
  const page = await graphGet(`${account.id}/media`, token, { fields: MEDIA_FIELDS, limit: "50" }, doFetch);
  const media = (Array.isArray(page["data"]) ? page["data"] : []) as MediaRow[];

  // media_audio_type came back empty on the collab edge; ask separately so a
  // refused field cannot sink the main read.
  let audioFilled: number | null = null;
  try {
    const audio = await graphGet(`${account.id}/media`, token, { fields: "id,media_audio_type", limit: "50" }, doFetch);
    const rows = (Array.isArray(audio["data"]) ? audio["data"] : []) as Record<string, unknown>[];
    audioFilled = rows.filter((r) => typeof r["media_audio_type"] === "string" && r["media_audio_type"]).length;
  } catch (err) {
    if (isRevoked(err) || isThrottled(err)) throw err;
  }

  let insightsOk = 0;
  const tried = media.slice(0, INSIGHTS_PER_READ);
  for (const m of tried) {
    try {
      await graphGet(`${m.id}/insights`, token, { metric: INSIGHT_METRICS }, doFetch);
      insightsOk += 1;
    } catch (err) {
      if (isRevoked(err) || isThrottled(err)) throw err;
    }
  }
  return summarize(account, profile, media, audioFilled, tried.length, insightsOk);
}
