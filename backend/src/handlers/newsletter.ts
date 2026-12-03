/**
 * POST /v1/newsletter (Cognito JWT required — origin-verify + WAF still apply)
 * — design §6.7: DynamoDB is the system of record so no signup is ever lost.
 *
 * ACCOUNT REQUIRED: the address comes from the caller's verified ID token,
 * never from the body. Cognito already proved the caller owns that inbox at
 * sign-up, so the subscriber is written confirmed and NO email is sent. The
 * old public form let bots enroll strangers' addresses; every enrollment
 * mailed a confirm link and some recipients reported it as spam (SES
 * complaint alarm, December 2026). An `email` field in the body is accepted
 * for older clients and ignored.
 *
 * First signup writes the SUB row (+ SUBS#ALL export mirror) and forwards the
 * address to the send provider. Repeats append the entry-point source and
 * backfill the phone; a row left unconfirmed by the old double opt-in flow is
 * confirmed now and its stale confirm token retired.
 */
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { AckResponse, NewsletterRequest } from "@niltv/types";
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyHandlerV2 } from "aws-lambda";
import { getDocClient, newsletterTokenKey, subscriberGsi, subscriberKey } from "../lib/db";
import { badRequest, forbidden, json, parseJsonBody, unauthorized } from "../lib/http";
import { forwardToProvider } from "../lib/newsletter-provider";
import { requireOriginVerify } from "../lib/origin";

const isConditionalCheckFailed = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as { name?: string }).name === "ConditionalCheckFailedException";

type SubscriberRow = { confirmed?: boolean; confirmToken?: string };

/** The caller's verified email from the ID token, or null (fail closed). */
function verifiedEmail(event: APIGatewayProxyEventV2WithJWTAuthorizer): { sub: string; email: string } | null {
  const claims = event.requestContext?.authorizer?.jwt?.claims ?? {};
  const sub = claims["sub"];
  const email = claims["email"];
  // HTTP API hands claims over as strings; tolerate a real boolean too.
  const verified = claims["email_verified"] === true || claims["email_verified"] === "true";
  if (typeof sub !== "string" || sub.length === 0) return null;
  if (typeof email !== "string" || !email.includes("@") || !verified) return null;
  return { sub, email: email.trim().toLowerCase() };
}

export const handler: APIGatewayProxyHandlerV2 = async (rawEvent) => {
  const event = rawEvent as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
  // Origin lockdown: only CloudFront (which injects x-origin-verify) may call.
  if (!requireOriginVerify(rawEvent)) return forbidden();

  // Access tokens carry no email claim, so they land here too: the clients
  // send the ID token (mobile client.ts, web app.js auth.getIdToken).
  const caller = verifiedEmail(event);
  if (!caller) return unauthorized();

  const request = NewsletterRequest.safeParse(parseJsonBody(event.body, event.isBase64Encoded === true));
  if (!request.success) return badRequest();

  const { phone, source } = request.data;
  const { sub, email } = caller;
  const db = getDocClient();
  const table = process.env.TABLE_NAME ?? "";
  const now = new Date().toISOString();

  const existing = (await db.send(new GetCommand({ TableName: table, Key: subscriberKey(email) }))).Item as
    | SubscriberRow
    | undefined;

  if (!existing) {
    try {
      await db.send(
        new PutCommand({
          TableName: table,
          Item: {
            ...subscriberKey(email),
            ...subscriberGsi(now, email),
            email,
            userId: sub,
            ...(phone ? { phone } : {}),
            sources: [source],
            createdAt: now,
            confirmed: true,
            confirmedAt: now,
            confirmedBy: "account",
          },
          ConditionExpression: "attribute_not_exists(PK)",
        }),
      );
      await forwardToProvider(email, source);
      return json(200, AckResponse.parse({ status: "ok" }));
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
      // Lost a race with a concurrent first signup: fall through to the
      // repeat path below against the row that won.
    }
  }

  // Repeat signup: append the (possibly new) source, backfill the phone,
  // confirm a row the old double opt-in left pending, keep createdAt and the
  // export mirror where they are.
  await db.send(
    new UpdateCommand({
      TableName: table,
      Key: subscriberKey(email),
      UpdateExpression:
        "SET sources = list_append(if_not_exists(sources, :empty), :source), updatedAt = :now, " +
        "userId = :sub, confirmed = :t, confirmedAt = if_not_exists(confirmedAt, :now), " +
        "confirmedBy = if_not_exists(confirmedBy, :by)" +
        (phone ? ", phone = :phone" : "") +
        " REMOVE confirmToken, confirmSentAt",
      ExpressionAttributeValues: {
        ":empty": [],
        ":source": [source],
        ":now": now,
        ":sub": sub,
        ":t": true,
        ":by": "account",
        ...(phone ? { ":phone": phone } : {}),
      },
    }),
  );

  if (existing && !existing.confirmed) {
    if (existing.confirmToken) {
      await db.send(new DeleteCommand({ TableName: table, Key: newsletterTokenKey(existing.confirmToken) }));
    }
    await forwardToProvider(email, source);
  }

  return json(200, AckResponse.parse({ status: "ok" }));
};
