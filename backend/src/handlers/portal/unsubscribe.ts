/**
 * POST /v1/unsubscribe?u={sub}&t={token}  (no sign-in)
 *
 * Turns off one member's activity email (notify.emails). Mail clients POST
 * here straight from the List-Unsubscribe header (RFC 8058 one-click, form
 * body ignored); the portal's /unsubscribe page POSTs here after asking.
 * Push, the badge and required email (welcome, Help replies) are untouched,
 * and Account turns email back on.
 *
 * The token is an HMAC of the sub (lib/portal/unsubscribe.ts), so a guessed
 * or edited link is refused. A valid link for an account that no longer has
 * a portal row still answers ok: there is nothing left to send to.
 */
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { UnsubscribeResponse } from "@niltv/types";
import type { APIGatewayProxyHandlerV2, APIGatewayProxyResultV2 } from "aws-lambda";
import { getDocClient, portalMemberKey } from "../../lib/db";
import { unsubscribeKey, validUnsubscribeToken } from "../../lib/portal/unsubscribe";

const table = (): string => {
  const name = process.env.TABLE_NAME;
  if (!name) throw new Error("TABLE_NAME is not set");
  return name;
};

const reply = (statusCode: number, body: object): APIGatewayProxyResultV2 => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

const isConditionFailed = (err: unknown): boolean =>
  (err as { name?: string } | null)?.name === "ConditionalCheckFailedException";

/** Set notify.emails = false. Older rows may have no notify map; give them one. */
export async function turnOffEmails(sub: string, now: Date): Promise<"off" | "no-member"> {
  const db = getDocClient();
  const at = now.toISOString();
  try {
    await db.send(
      new UpdateCommand({
        TableName: table(),
        Key: portalMemberKey(sub),
        UpdateExpression: "SET #n.#e = :off, updatedAt = :at",
        ConditionExpression: "attribute_exists(PK) AND attribute_type(#n, :map)",
        ExpressionAttributeNames: { "#n": "notify", "#e": "emails" },
        ExpressionAttributeValues: { ":off": false, ":at": at, ":map": "M" },
      }),
    );
    return "off";
  } catch (err) {
    if (!isConditionFailed(err)) throw err;
  }
  try {
    await db.send(
      new UpdateCommand({
        TableName: table(),
        Key: portalMemberKey(sub),
        UpdateExpression: "SET #n = :notify, updatedAt = :at",
        ConditionExpression: "attribute_exists(PK) AND attribute_not_exists(#n)",
        ExpressionAttributeNames: { "#n": "notify" },
        ExpressionAttributeValues: { ":notify": { emails: false }, ":at": at },
      }),
    );
    return "off";
  } catch (err) {
    if (!isConditionFailed(err)) throw err;
    return "no-member";
  }
}

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  const sub = event.queryStringParameters?.["u"] ?? "";
  const token = event.queryStringParameters?.["t"] ?? "";
  if (!sub || !token || sub.length > 128 || token.length > 128) {
    return reply(400, { code: "BAD_LINK", message: "This unsubscribe link is incomplete." });
  }
  const key = await unsubscribeKey();
  if (!key) return reply(503, { code: "UNAVAILABLE", message: "Unsubscribe is not available right now." });
  if (!validUnsubscribeToken(key, sub, token)) {
    return reply(403, { code: "BAD_LINK", message: "This unsubscribe link is not valid." });
  }
  const result = await turnOffEmails(sub, new Date());
  console.log(JSON.stringify({ event: "portal-unsubscribe", sub, result }));
  const body: UnsubscribeResponse = { ok: true };
  return reply(200, body);
};
