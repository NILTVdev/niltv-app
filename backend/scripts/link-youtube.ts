/**
 * Record which clips are also on the NIL TV YouTube channel, and add the
 * long-form episodes that exist only on YouTube.
 *
 * Reads scripts/data/youtube-links.json:
 *   links    [{ contentId, youtubeId, youtubeOrientation }]
 *            sets youtubeId + youtubeOrientation on an existing CONTENT row.
 *            The website then plays the clip through YouTube's player; the
 *            app keeps playing the row's own file.
 *   episodes [{ youtubeId, title, description, durationSec, publishedAt, channelId, athleteId }]
 *            creates CONTENT row yt-{youtubeId} with provider "embed" and the
 *            YouTube watch URL as playbackUrl. No file of ours exists, so the
 *            app shows its "Watch on the web" link-out, and the partner feed
 *            skips the row (no syndication file).
 *
 * Safe to re-run: unchanged rows are skipped, a row that already carries a
 * DIFFERENT youtubeId is reported and left alone unless --force, and an
 * existing yt- row is never overwritten.
 *
 * DEPLOY FIRST: the api stack must know youtubeId/youtubeOrientation, or the
 * fields are written but never served.
 *
 * Run (from backend/):
 *   npx tsx scripts/link-youtube.ts                     dry run on dev
 *   npx tsx scripts/link-youtube.ts --apply             write dev
 *   npx tsx scripts/link-youtube.ts --stage prod --confirm-prod --apply
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { Content, Orientation, YouTubeId } from "@niltv/types";
import { z } from "zod";
import { channelContentGsi1Pk, channelKey, contentKey, getDocClient, profileKey } from "../src/lib/db";

const TABLES = { dev: "niltv-dev", prod: "niltv-prod" } as const;
type Stage = keyof typeof TABLES;

const Link = z.object({ contentId: z.string().min(1), youtubeId: YouTubeId, youtubeOrientation: Orientation });
const Episode = z.object({
  youtubeId: YouTubeId,
  title: z.string().min(1),
  description: z.string(),
  durationSec: z.number().nonnegative(),
  publishedAt: z.string().datetime(),
  channelId: z.string().min(1),
  athleteId: z.string().min(1),
});
const LinksFile = z.object({ links: z.array(Link), episodes: z.array(Episode).default([]) });

interface Args {
  stage: Stage;
  apply: boolean;
  force: boolean;
  confirmProd: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { stage: "dev", apply: false, force: false, confirmProd: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const [flag, inline] = arg.includes("=") ? (arg.split("=", 2) as [string, string]) : [arg, undefined];
    if (flag === "--apply") args.apply = true;
    else if (flag === "--force") args.force = true;
    else if (flag === "--confirm-prod") args.confirmProd = true;
    else if (flag === "--stage") {
      const value = inline ?? argv[++i];
      if (value !== "dev" && value !== "prod") throw new Error(`--stage must be dev or prod (got ${value})`);
      args.stage = value;
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (args.stage === "prod" && !args.confirmProd) throw new Error("prod needs --confirm-prod");
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const table = TABLES[args.stage];
  const db = getDocClient();
  const file = LinksFile.parse(JSON.parse(readFileSync(join(__dirname, "data", "youtube-links.json"), "utf8")));
  const mode = args.apply ? "APPLY" : "dry run";
  console.log(`link-youtube: ${args.stage} (${table}), ${mode}: ${file.links.length} links, ${file.episodes.length} episodes`);

  const counts = { linked: 0, unchanged: 0, missing: 0, conflict: 0, created: 0, exists: 0 };

  for (const link of file.links) {
    const { Item: row } = await db.send(new GetCommand({ TableName: table, Key: contentKey(link.contentId) }));
    if (!row || typeof row["publishedAt"] !== "string") {
      counts.missing++;
      console.log(`  missing   ${link.contentId} (no published row)`);
      continue;
    }
    if (row["youtubeId"] === link.youtubeId && row["youtubeOrientation"] === link.youtubeOrientation) {
      counts.unchanged++;
      continue;
    }
    if (typeof row["youtubeId"] === "string" && row["youtubeId"] !== link.youtubeId && !args.force) {
      counts.conflict++;
      console.log(`  conflict  ${link.contentId}: has ${String(row["youtubeId"])}, file says ${link.youtubeId} (--force to replace)`);
      continue;
    }
    counts.linked++;
    console.log(`  link      ${link.contentId} -> ${link.youtubeId} (${link.youtubeOrientation})`);
    if (args.apply) {
      await db.send(
        new UpdateCommand({
          TableName: table,
          Key: contentKey(link.contentId),
          UpdateExpression: "SET youtubeId = :y, youtubeOrientation = :o",
          ConditionExpression: "attribute_exists(PK)",
          ExpressionAttributeValues: { ":y": link.youtubeId, ":o": link.youtubeOrientation },
        }),
      );
    }
  }

  for (const ep of file.episodes) {
    const id = `yt-${ep.youtubeId}`;
    const { Item: existing } = await db.send(new GetCommand({ TableName: table, Key: contentKey(id) }));
    if (existing) {
      counts.exists++;
      console.log(`  exists    ${id} (left as is)`);
      continue;
    }
    const [channel, profile] = await Promise.all([
      db.send(new GetCommand({ TableName: table, Key: channelKey(ep.channelId) })),
      db.send(new GetCommand({ TableName: table, Key: profileKey(ep.athleteId) })),
    ]);
    if (!channel.Item || !profile.Item) {
      throw new Error(`${id}: channel ${ep.channelId} or profile ${ep.athleteId} missing on ${args.stage}`);
    }
    const watchUrl = `https://www.youtube.com/watch?v=${ep.youtubeId}`;
    const entity = Content.parse({
      id,
      title: ep.title,
      channelId: ep.channelId,
      athleteId: ep.athleteId,
      description: ep.description,
      provider: "embed",
      playbackUrl: watchUrl,
      thumbUrl: `https://i.ytimg.com/vi/${ep.youtubeId}/maxresdefault.jpg`,
      duration: ep.durationSec,
      transcodeStatus: "published",
      rightsConfirmed: true, // our own channel's episode
      publishedAt: ep.publishedAt,
      sourcePlatform: "youtube",
      sourcePostId: ep.youtubeId,
      sourceUrl: watchUrl,
      youtubeId: ep.youtubeId,
      youtubeOrientation: "horizontal",
      orientation: "horizontal",
      assetType: "episode",
    });
    counts.created++;
    console.log(`  create    ${id} "${ep.title}" on ${ep.channelId}`);
    if (args.apply) {
      await db.send(
        new PutCommand({
          TableName: table,
          Item: {
            ...contentKey(id),
            ...entity,
            GSI1PK: channelContentGsi1Pk(ep.channelId),
            GSI1SK: ep.publishedAt,
            GSI2PK: profileKey(ep.athleteId).PK,
            GSI2SK: ep.publishedAt,
          },
          ConditionExpression: "attribute_not_exists(PK)",
        }),
      );
    }
  }

  console.log(
    `link-youtube: ${mode} done. linked ${counts.linked}, unchanged ${counts.unchanged}, missing ${counts.missing}, ` +
      `conflict ${counts.conflict}, episodes created ${counts.created}, already there ${counts.exists}`,
  );
  if (!args.apply) console.log("link-youtube: nothing written; rerun with --apply");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
