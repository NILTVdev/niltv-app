/**
 * People staff added before they had a niltv.com account
 * (PORTAL#INVITES / EMAIL#{email}). Each gets an email to create the account
 * on niltv.com, which sends them back to the portal; their first portal
 * sign-in with that address makes them a member (lib/portal/join.ts).
 */
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { INVITE_RESEND_MS, MemberInvite } from "@niltv/types";
import { MEMBER_INVITES_PK, getDocClient, memberInviteKey } from "../db";

const table = (): string => process.env.TABLE_NAME ?? "";

const isConditionFailed = (err: unknown): boolean =>
  (err as { name?: string } | null)?.name === "ConditionalCheckFailedException";

function parseInvite(item: Record<string, unknown> | undefined): MemberInvite | undefined {
  if (!item) return undefined;
  const parsed = MemberInvite.safeParse(item);
  if (!parsed.success) {
    console.warn("portal: unreadable member invite", item["SK"], parsed.error.issues[0]);
    return undefined;
  }
  return parsed.data;
}

export async function listInvites(): Promise<MemberInvite[]> {
  const rows: MemberInvite[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await getDocClient().send(
      new QueryCommand({
        TableName: table(),
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": MEMBER_INVITES_PK },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of page.Items ?? []) {
      const row = parseInvite(item);
      if (row) rows.push(row);
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows.sort((a, b) => b.invitedAt.localeCompare(a.invitedAt));
}

export async function getInvite(email: string): Promise<MemberInvite | undefined> {
  const out = await getDocClient().send(new GetCommand({ TableName: table(), Key: memberInviteKey(email) }));
  return parseInvite(out.Item);
}

/** Write (or replace) an invite. A replaced invite keeps its send times, so the resend wait still holds. */
export async function saveInvite(invite: MemberInvite): Promise<MemberInvite> {
  const known = await getInvite(invite.email);
  const row: MemberInvite = {
    ...invite,
    email: invite.email.trim().toLowerCase(),
    ...(known?.queuedAt ? { queuedAt: known.queuedAt } : {}),
    ...(known?.sentAt ? { sentAt: known.sentAt } : {}),
  };
  await getDocClient().send(new PutCommand({ TableName: table(), Item: { ...memberInviteKey(row.email), ...row } }));
  return row;
}

export async function deleteInvite(email: string): Promise<boolean> {
  const out = await getDocClient().send(
    new DeleteCommand({ TableName: table(), Key: memberInviteKey(email), ReturnValues: "ALL_OLD" }),
  );
  return out.Attributes !== undefined;
}

/** Reserve an invite email: false while one went out in the last INVITE_RESEND_MS, or the invite is gone. */
export async function claimInviteSend(email: string, at: Date): Promise<boolean> {
  try {
    await getDocClient().send(
      new UpdateCommand({
        TableName: table(),
        Key: memberInviteKey(email),
        UpdateExpression: "SET queuedAt = :at",
        ConditionExpression: "attribute_exists(PK) AND (attribute_not_exists(queuedAt) OR queuedAt < :cutoff)",
        ExpressionAttributeValues: {
          ":at": at.toISOString(),
          ":cutoff": new Date(at.getTime() - INVITE_RESEND_MS).toISOString(),
        },
      }),
    );
    return true;
  } catch (err) {
    if (isConditionFailed(err)) return false;
    throw err;
  }
}

/** Queueing failed: give the reservation back so staff can try again. */
export async function releaseInviteSend(email: string, at: Date): Promise<void> {
  try {
    await getDocClient().send(
      new UpdateCommand({
        TableName: table(),
        Key: memberInviteKey(email),
        UpdateExpression: "REMOVE queuedAt",
        ConditionExpression: "queuedAt = :at",
        ExpressionAttributeValues: { ":at": at.toISOString() },
      }),
    );
  } catch (err) {
    if (!isConditionFailed(err)) throw err;
  }
}

export async function markInviteMailed(email: string, at: Date): Promise<void> {
  try {
    await getDocClient().send(
      new UpdateCommand({
        TableName: table(),
        Key: memberInviteKey(email),
        UpdateExpression: "SET sentAt = :at",
        ConditionExpression: "attribute_exists(PK)",
        ExpressionAttributeValues: { ":at": at.toISOString() },
      }),
    );
  } catch (err) {
    // They joined while the email was on its way.
    if (!isConditionFailed(err)) throw err;
  }
}
