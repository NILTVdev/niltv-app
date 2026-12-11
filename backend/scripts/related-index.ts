/**
 * "More like this" index (internal #10): rank every clip's related list by
 * shared tags and store it as `relatedIds`, the same pass the hourly ingest
 * runs last. Use it to fill the lists right after a deploy or a backfill
 * instead of waiting for the next run. Dry run by default.
 *
 *   npx tsx scripts/related-index.ts --stage dev                 # counts and a sample, no writes
 *   npx tsx scripts/related-index.ts --stage dev --apply         # write the changed lists
 *   npx tsx scripts/related-index.ts --stage prod --apply --confirm-prod
 */
import type { Item } from "../src/lib/shape";
import {
  RELATED_LIMIT,
  computeRelated,
  defaultRelatedIndexDeps,
  relatedChanges,
  relatedScanInput,
  runRelatedIndex,
} from "../src/lib/related";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
const stage = opt("stage") ?? "dev";
const apply = flag("apply");
if (apply && stage === "prod" && !flag("confirm-prod")) throw new Error("writing prod content rows: pass --confirm-prod");
const table = `niltv-${stage}`;
process.env.TABLE_NAME = table;

async function main(): Promise<void> {
  const deps = defaultRelatedIndexDeps();
  if (apply) {
    const outcome = await runRelatedIndex(table, deps);
    if (outcome.status === "failed") process.exit(1);
    return;
  }
  const rows: Item[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const out = await deps.scan(relatedScanInput(table, key));
    rows.push(...(out.Items ?? []));
    key = out.LastEvaluatedKey;
  } while (key);
  const related = computeRelated(rows);
  const changes = relatedChanges(rows, related);
  const lengths = [...related.values()].map((ids) => ids.length);
  console.log(JSON.stringify({
    stage,
    dryRun: true,
    listableClips: related.size,
    withFullRail: lengths.filter((n) => n >= RELATED_LIMIT).length,
    withSomeTagPicks: lengths.filter((n) => n > 0).length,
    withNoTagPicks: lengths.filter((n) => n === 0).length,
    rowsToWrite: changes.length,
    sample: changes.slice(0, 5),
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
