/**
 * portal-instagram-pull: once a day, read every connected athlete's
 * Instagram account with their own token and keep a count-only summary
 * (lib/portal/instagram.ts). Nothing runs while Settings has Instagram
 * connect off.
 *
 * A token Meta refuses (the athlete removed the app, or moved the account)
 * marks the link revoked and stops reading it, so it alerts once. Any other
 * failure keeps the link and records Meta's code. Throttling stops the run.
 */
import type { InstagramPullSummary } from "@niltv/types";
import { MetaError, decryptToken, isRevoked, isThrottled, listLinks, putLink, readAccount, savePull } from "../../lib/portal/instagram";
import { getSettings } from "../../lib/portal/members";

export interface PullResult {
  read: number;
  failed: number;
  revoked: number;
  throttled: boolean;
  skipped?: "off";
}

export const handler = async (): Promise<PullResult> => {
  const result: PullResult = { read: 0, failed: 0, revoked: 0, throttled: false };
  const settings = await getSettings();
  if (settings.instagramConnect === "off") return { ...result, skipped: "off" };

  const now = new Date();
  const at = now.toISOString();
  const day = at.slice(0, 10);
  for (const link of await listLinks()) {
    if (link.status !== "connected") continue;
    const summaries: InstagramPullSummary[] = [];
    let lastErrorCode: number | undefined;
    try {
      const token = await decryptToken(link.sub, link.tokenCipher);
      for (const account of link.accounts) {
        try {
          summaries.push(await readAccount(account, token));
        } catch (err) {
          if (isRevoked(err) || isThrottled(err)) throw err;
          const code = err instanceof MetaError ? err.code : undefined;
          lastErrorCode = code;
          summaries.push({
            accountId: account.id,
            username: account.username,
            mediaRead: 0,
            likesVisible: 0,
            videos: 0,
            videosWithFile: 0,
            audioTypeFilled: null,
            insightsTried: 0,
            insightsOk: 0,
            ...(code !== undefined ? { errorCode: code } : {}),
          });
          console.error("portal: instagram pull failed", link.sub, account.id, err instanceof MetaError ? err.message : err);
        }
      }
    } catch (err) {
      if (isThrottled(err)) {
        result.throttled = true;
        console.error("portal: instagram pull failed, Meta is throttling; stopping until tomorrow", (err as MetaError).message);
        break;
      }
      if (isRevoked(err)) {
        result.revoked += 1;
        await putLink({ ...link, status: "revoked", lastErrorCode: (err as MetaError).code, lastPullAt: at });
        console.error("portal: instagram pull failed, token revoked; athlete must connect again", link.sub);
        continue;
      }
      result.failed += 1;
      console.error("portal: instagram pull failed", link.sub, err instanceof MetaError ? err.message : err);
      continue;
    }
    if (lastErrorCode !== undefined) result.failed += 1;
    else result.read += 1;
    const { lastErrorCode: _old, ...rest } = link;
    await putLink({
      ...rest,
      lastPullAt: at,
      lastPull: summaries,
      ...(lastErrorCode !== undefined ? { lastErrorCode } : {}),
    });
    await savePull(link.sub, day, at, summaries);
  }
  console.log(JSON.stringify({ portal: "instagram-pull", ...result }));
  return result;
};
