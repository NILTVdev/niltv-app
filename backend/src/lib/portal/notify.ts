/**
 * Portal notices: request handlers drop a small notice on an SQS queue and
 * return; the portal-notify Lambda (handlers/portal/notify.ts) resolves who
 * should hear about it and how (push, summary email, or an email now). Keeps SES out of the request
 * path. Emails that are the only copy (Help, requests, welcome, staff work
 * queues) throw on failure there, so SQS retries them and the dead-letter
 * queue keeps them.
 */
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import type { HelpTopic } from "@niltv/types";

export type PortalNotice =
  | { type: "message"; convId: string; messageId: string; seq: number }
  | { type: "posting.new"; postingId: string }
  | { type: "posting.interest"; postingId: string; personSub: string }
  | { type: "posting.decision"; postingId: string; personSub: string }
  | { type: "ask.new"; askId: string }
  /** an athlete asked to claim an ask that needs approval */
  | { type: "ask.claim"; askId: string; personSub: string }
  | { type: "ask.submitted"; askId: string; personSub: string }
  /** staff moved a claim: approved, declined, sent back or accepted */
  | { type: "ask.decision"; askId: string; personSub: string }
  | { type: "event.new"; eventId: string }
  | { type: "event.locked"; eventId: string }
  /** a set event's time moved (staff edited it) */
  | { type: "event.changed"; eventId: string; previousStartsAt?: string }
  | { type: "event.cancelled"; eventId: string }
  /** the times to pick from changed, or staff reopened a set event */
  | { type: "event.times"; eventId: string }
  /** staff asked the people who have not answered */
  | { type: "event.reminder"; eventId: string }
  | { type: "request.new"; requestId: string }
  | { type: "help"; sub: string; topic: HelpTopic; message: string }
  | { type: "welcome"; sub: string }
  /** an accepted athlete with no account: ask them to create one */
  | { type: "invite"; applicationId: number }
  /** someone staff added before they had an account: ask them to create one */
  | { type: "member.invite"; email: string };

let sqs: SQSClient | undefined;
const getSqs = (): SQSClient => (sqs ??= new SQSClient({}));

/**
 * Message notices wait a minute so someone reading the thread in the open
 * portal has seen it before a push would go out.
 */
export const MESSAGE_NOTICE_DELAY_SECONDS = 60;

/** For a notice the caller records as sent: a failure has to reach them. */
export async function enqueueOrThrow(notice: PortalNotice): Promise<void> {
  const url = process.env.NOTIFY_QUEUE_URL;
  if (!url) throw new Error("NOTIFY_QUEUE_URL unset");
  await getSqs().send(
    new SendMessageCommand({
      QueueUrl: url,
      MessageBody: JSON.stringify(notice),
      ...(notice.type === "message" ? { DelaySeconds: MESSAGE_NOTICE_DELAY_SECONDS } : {}),
    }),
  );
}

export async function enqueue(notice: PortalNotice): Promise<void> {
  try {
    await enqueueOrThrow(notice);
  } catch (err) {
    // A lost email must never fail the request that caused it.
    console.error("portal: notice enqueue failed", notice.type, err);
  }
}
