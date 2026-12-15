/**
 * One email per notice and address, even when SQS hands the notifier the same
 * notice twice (a duplicate delivery, or a retried batch after a timeout).
 *
 * PORTAL#SENT#{sqsMessageId} / TO#{address}: written as "sending" before the
 * email goes out and marked "sent" once SES takes it. A later delivery skips
 * a sent address. A row left "sending" (the run died mid-send) is tried again
 * after SENDING_STALE_MS: one possible duplicate beats a lost email.
 */
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { getDocClient } from "../db";

export const SENDING_STALE_MS = 2 * 60 * 1000;
/** Kept for a while for reference; the notice cannot come back after the queue's 14-day retention. */
const KEEP_DAYS = 15;

const table = (): string => {
  const name = process.env.TABLE_NAME;
  if (!name) throw new Error("TABLE_NAME is not set");
  return name;
};

export const sentKey = (noticeKey: string, address: string) => ({
  PK: `PORTAL#SENT#${noticeKey}`,
  SK: `TO#${address.trim().toLowerCase()}`,
});

const isConditionFailed = (err: unknown): boolean =>
  (err as { name?: string } | null)?.name === "ConditionalCheckFailedException";

/** True when this run should send; false when the address already has it (or another run is sending it now). */
export async function claimSend(noticeKey: string, address: string, now: Date = new Date()): Promise<boolean> {
  const db = getDocClient();
  const Key = sentKey(noticeKey, address);
  const at = now.toISOString();
  const expiresAt = Math.floor(now.getTime() / 1000) + KEEP_DAYS * 86_400;
  try {
    await db.send(
      new PutCommand({
        TableName: table(),
        Item: { ...Key, status: "sending", at, expiresAt },
        ConditionExpression: "attribute_not_exists(PK)",
      }),
    );
    return true;
  } catch (err) {
    if (!isConditionFailed(err)) throw err;
  }
  const row = (await db.send(new GetCommand({ TableName: table(), Key, ConsistentRead: true }))).Item;
  if (!row || row["status"] === "sent") return !row;
  if (now.getTime() - Date.parse(String(row["at"])) < SENDING_STALE_MS) return false;
  // Left "sending" by a run that died: take it over.
  try {
    await db.send(
      new UpdateCommand({
        TableName: table(),
        Key,
        UpdateExpression: "SET #at = :at",
        ConditionExpression: "#status = :sending AND #at = :old",
        ExpressionAttributeNames: { "#at": "at", "#status": "status" },
        ExpressionAttributeValues: { ":at": at, ":sending": "sending", ":old": row["at"] },
      }),
    );
    return true;
  } catch (err) {
    if (isConditionFailed(err)) return false;
    throw err;
  }
}

export async function markSent(noticeKey: string, address: string): Promise<void> {
  await getDocClient().send(
    new UpdateCommand({
      TableName: table(),
      Key: sentKey(noticeKey, address),
      UpdateExpression: "SET #status = :sent",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: { ":sent": "sent" },
    }),
  );
}

/** SES refused it: forget the claim so the retry sends. */
export async function releaseSend(noticeKey: string, address: string): Promise<void> {
  await getDocClient().send(new DeleteCommand({ TableName: table(), Key: sentKey(noticeKey, address) }));
}
