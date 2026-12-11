/**
 * GET/PATCH /v1/me, PUT /v1/me/{appearance,email,notification-preferences}
 * (JWT) — identity plus everything gated UI needs in one call, mapped from
 * the full USER#{sub} partition. Never cached (Cache-Control private, no-store).
 */
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  MeAppearancePutRequest,
  MeUpdateRequest,
  NotificationPreferencesPutRequest,
} from "@niltv/types";
import type { APIGatewayProxyHandlerV2WithJWTAuthorizer } from "aws-lambda";
import { getDocClient, subscriberKey, userKey } from "../lib/db";
import { badRequest, forbidden, json, notFound, parseJsonBody, unauthorized } from "../lib/http";
import { requireOriginVerify } from "../lib/origin";
import { type Item, mapUserPartition } from "../lib/shape";

export const handler: APIGatewayProxyHandlerV2WithJWTAuthorizer = async (event) => {
  // Origin lockdown: only CloudFront (which injects x-origin-verify) may call.
  if (!requireOriginVerify(event)) return forbidden();

  // Fail closed: no usable sub claim → 401, never a guess (conventions §Auth).
  const claims = event.requestContext?.authorizer?.jwt?.claims ?? {};
  const sub = claims["sub"];
  if (typeof sub !== "string" || sub.length === 0) return unauthorized();

  const db = getDocClient();
  const table = process.env.TABLE_NAME ?? "";
  const method = event.requestContext?.http?.method;
  const path = event.rawPath ?? event.requestContext?.http?.path ?? "";
  const isPatch = method === "PATCH";
  const isAppearancePut = method === "PUT" && path.endsWith("/appearance");
  const isNotificationPreferencesPut = method === "PUT" && path.endsWith("/notification-preferences");
  const isVerifiedEmailPut = method === "PUT" && path.endsWith("/email");

  if (isPatch) {
    const request = MeUpdateRequest.safeParse(parseJsonBody(event.body, event.isBase64Encoded === true));
    if (!request.success) return badRequest();

    try {
      await db.send(
        new UpdateCommand({
          TableName: table,
          Key: userKey(sub),
          ConditionExpression: "attribute_exists(PK)",
          UpdateExpression: "SET displayName = :displayName",
          ExpressionAttributeValues: { ":displayName": request.data.displayName },
        }),
      );
    } catch (err) {
      if (
        typeof err === "object" &&
        err !== null &&
        (err as { name?: string }).name === "ConditionalCheckFailedException"
      ) {
        return notFound();
      }
      throw err;
    }
  } else if (isAppearancePut) {
    const request = MeAppearancePutRequest.safeParse(
      parseJsonBody(event.body, event.isBase64Encoded === true),
    );
    if (!request.success) return badRequest();

    try {
      await db.send(
        new UpdateCommand({
          TableName: table,
          Key: userKey(sub),
          ConditionExpression: "attribute_exists(PK)",
          UpdateExpression: "SET appearance = :appearance",
          ExpressionAttributeValues: { ":appearance": request.data.appearance },
        }),
      );
    } catch (err) {
      if (
        typeof err === "object" &&
        err !== null &&
        (err as { name?: string }).name === "ConditionalCheckFailedException"
      ) {
        return notFound();
      }
      throw err;
    }
  } else if (isNotificationPreferencesPut) {
    const request = NotificationPreferencesPutRequest.safeParse(
      parseJsonBody(event.body, event.isBase64Encoded === true),
    );
    if (!request.success) return badRequest();

    try {
      await db.send(
        new UpdateCommand({
          TableName: table,
          Key: userKey(sub),
          ConditionExpression: "attribute_exists(PK)",
          UpdateExpression: "SET notificationPreferences = :notificationPreferences",
          ExpressionAttributeValues: { ":notificationPreferences": request.data.notificationPreferences },
        }),
      );
    } catch (err) {
      if (
        typeof err === "object" &&
        err !== null &&
        (err as { name?: string }).name === "ConditionalCheckFailedException"
      ) {
        return notFound();
      }
      throw err;
    }
  } else if (isVerifiedEmailPut) {
    const email = claims["email"];
    const emailVerified = claims["email_verified"];
    if (
      typeof email !== "string" ||
      !email.includes("@") ||
      (emailVerified !== true && emailVerified !== "true")
    ) {
      return badRequest();
    }

    const normalizedEmail = email.trim().toLowerCase();
    const current = await db.send(
      new GetCommand({
        TableName: table,
        Key: userKey(sub),
        ConsistentRead: true,
        ProjectionExpression: "#email",
        ExpressionAttributeNames: { "#email": "email" },
      }),
    );
    if (!current.Item) return notFound();

    const previousEmail =
      typeof current.Item["email"] === "string" ? current.Item["email"].trim().toLowerCase() : "";
    if (previousEmail !== normalizedEmail) {
      try {
        await db.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: table,
                  Key: userKey(sub),
                  ConditionExpression: previousEmail
                    ? "attribute_exists(PK) AND #email = :previousEmail"
                    : "attribute_exists(PK)",
                  UpdateExpression: "SET #email = :email",
                  ExpressionAttributeNames: { "#email": "email" },
                  ExpressionAttributeValues: {
                    ":email": normalizedEmail,
                    ...(previousEmail ? { ":previousEmail": previousEmail } : {}),
                  },
                },
              },
              ...(previousEmail
                ? [{ Delete: { TableName: table, Key: subscriberKey(previousEmail) } }]
                : []),
            ],
          }),
        );
      } catch (err) {
        if (
          typeof err === "object" &&
          err !== null &&
          (err as { name?: string }).name === "TransactionCanceledException"
        ) {
          const currentAfterConflict = await db.send(
            new GetCommand({
              TableName: table,
              Key: userKey(sub),
              ProjectionExpression: "#email",
              ExpressionAttributeNames: { "#email": "email" },
            }),
          );
          if (!currentAfterConflict.Item) return notFound();
          const currentEmail =
            typeof currentAfterConflict.Item["email"] === "string"
              ? currentAfterConflict.Item["email"].trim().toLowerCase()
              : "";
          if (currentEmail !== normalizedEmail) throw err;
        } else {
          throw err;
        }
      }
    }
  }

  // Full-partition query (META + FOLLOW# + VOTE# + NOTIF# + the rest),
  // paginated defensively — a heavy follower's partition may exceed one page.
  const rows: Item[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": userKey(sub).PK },
        ...(isPatch || isAppearancePut || isNotificationPreferencesPut || isVerifiedEmailPut
          ? { ConsistentRead: true }
          : {}),
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }),
    );
    rows.push(...((page.Items ?? []) as Item[]));
    exclusiveStartKey = page.LastEvaluatedKey;
  } while (exclusiveStartKey);

  const body = mapUserPartition(sub, rows);
  if (!body) return notFound();
  return json(200, body, "private, no-store");
};
