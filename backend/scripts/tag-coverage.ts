/**
 * Tag coverage report (internal #10): how much of the published library a
 * tag-based "more like this" rail can match, where the tags came from, and
 * how far the tagging backfill has reached. Re-run it to track the backfill.
 *
 *   npx tsx scripts/tag-coverage.ts --stage dev [--since 2026-10-01] [--channels 15] [--csv out.csv]
 */
import { writeFileSync } from "node:fs";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import { getDocClient } from "../src/lib/db";
import { reviewReasons } from "../src/lib/enrich";
import type { Item } from "../src/lib/shape";
import { matchDimensions, tagCoverage } from "../src/lib/tag-coverage";

const args = process.argv.slice(2);
const opt = (n: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
const stage = opt("stage") ?? "dev";
const since = opt("since");
const channelLimit = Number(opt("channels") ?? 15);
if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error("--since takes YYYY-MM-DD");
if (!Number.isInteger(channelLimit) || channelLimit < 0) throw new Error("--channels takes a whole number");
const table = `niltv-${stage}`;
process.env.TABLE_NAME = table;
const db = getDocClient();

const csvCell = (v: unknown): string => {
  const s = Array.isArray(v) ? v.join("; ") : v === undefined || v === null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main(): Promise<void> {
  const rows: Item[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const out = await db.send(new ScanCommand({ TableName: table, FilterExpression: "begins_with(PK, :c) AND SK = :m AND attribute_not_exists(removed) AND transcodeStatus = :p", ExpressionAttributeValues: { ":c": "CONTENT#", ":m": "META", ":p": "published" }, ExclusiveStartKey: key }));
    rows.push(...((out.Items ?? []) as Item[]));
    key = out.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);

  const scoped = since ? rows.filter((r) => typeof r["publishedAt"] === "string" && r["publishedAt"] >= since) : rows;
  const report = tagCoverage(scoped);
  console.log(JSON.stringify({
    stage,
    ...(since ? { since } : {}),
    ...report,
    byChannel: report.byChannel.slice(0, channelLimit),
    ...(report.byChannel.length > channelLimit ? { channelsOmitted: report.byChannel.length - channelLimit } : {}),
  }, null, 2));

  const csv = opt("csv");
  if (csv) {
    const lines = ["id,channelId,publishedAt,aiTagged,dimensions,school,sports,contentType,categories,reviewReasons"];
    for (const r of scoped) {
      lines.push([
        r["id"], r["channelId"], r["publishedAt"], typeof r["aiTaggedAt"] === "string" ? "yes" : "no",
        matchDimensions(r), r["school"], r["sports"] ?? r["sport"], r["contentType"], r["categories"], reviewReasons(r),
      ].map(csvCell).join(","));
    }
    writeFileSync(csv, lines.join("\n"));
    console.log(`wrote ${csv}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
