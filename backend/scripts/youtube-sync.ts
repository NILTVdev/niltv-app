/**
 * Run the hourly YouTube pass (src/lib/youtube.ts) by hand.
 *
 * The key comes from YOUTUBE_API_KEY, else SSM /niltv/{stage}/youtube-api-key.
 *
 *   npx tsx scripts/youtube-sync.ts                        dry run on dev: print the plan
 *   npx tsx scripts/youtube-sync.ts --apply                write dev
 *   npx tsx scripts/youtube-sync.ts --check                accuracy check: forget every
 *        existing link, re-match from scratch, and compare with what is stored
 *   npx tsx scripts/youtube-sync.ts --stage prod --confirm-prod --apply
 */
import {
  applyYoutubeSync,
  fetchChannelUploads,
  planYoutubeSync,
  scanClipRows,
  siteClipFrom,
  summarizePlan,
  youtubeKeyFromSsm,
} from "../src/lib/youtube";

const TABLES = { dev: "niltv-dev", prod: "niltv-prod" } as const;
type Stage = keyof typeof TABLES;

function parseArgs(argv: string[]): { stage: Stage; apply: boolean; check: boolean; confirmProd: boolean; verbose: boolean } {
  const stageAt = argv.indexOf("--stage");
  const stage = (stageAt >= 0 ? argv[stageAt + 1] : "dev") as Stage;
  if (!(stage in TABLES)) throw new Error(`--stage must be dev or prod, got ${String(stage)}`);
  const args = {
    stage,
    apply: argv.includes("--apply"),
    check: argv.includes("--check"),
    confirmProd: argv.includes("--confirm-prod"),
    verbose: argv.includes("--verbose"),
  };
  if (args.stage === "prod" && args.apply && !args.confirmProd) throw new Error("prod writes need --confirm-prod");
  if (args.check && args.apply) throw new Error("--check never writes; drop --apply");
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const table = TABLES[args.stage];
  const key = process.env.YOUTUBE_API_KEY?.trim() || (await youtubeKeyFromSsm(`/niltv/${args.stage}/youtube-api-key`)).key;
  if (!key) throw new Error(`no key: set YOUTUBE_API_KEY or create /niltv/${args.stage}/youtube-api-key`);

  const now = new Date();
  const uploads = await fetchChannelUploads(key);
  const rows = await scanClipRows(table);
  const clips = rows.map(siteClipFrom);
  const playable = uploads.videos.filter((v) => v.playable).length;
  console.log(
    `youtube-sync: ${args.stage} (${table}): ${uploads.videos.length} uploads, ${playable} playable, ` +
      `${uploads.complete ? "complete" : "PARTIAL"} read; ${clips.length} content rows`,
  );

  if (args.check) {
    // Forget the links (except yt- rows, which are the upload itself) and see
    // whether the matcher finds the same ones on its own.
    const stored = new Map(clips.filter((c) => c.youtubeId && !c.ytOnly && !c.removed).map((c) => [c.id, c.youtubeId as string]));
    const blank = clips.map((c) =>
      c.ytOnly ? c : { ...c, youtubeId: undefined, youtubeLinkBy: undefined, youtubeCandidate: undefined },
    );
    const plan = planYoutubeSync(uploads.videos, uploads.complete, blank as typeof clips, now);
    const found = new Map(plan.link.map((l) => [l.clipId, l.youtubeId]));
    const unsure = new Map(plan.unsure.map((u) => [u.clipId, u.youtubeId]));
    let same = 0;
    let other = 0;
    let parked = 0;
    let missed = 0;
    for (const [clip, yt] of stored) {
      if (found.get(clip) === yt) same++;
      else if (found.has(clip)) {
        other++;
        console.log(`  DIFFERENT ${clip}: stored ${yt}, matcher ${String(found.get(clip))}`);
      } else if (unsure.get(clip) === yt) parked++;
      else {
        missed++;
        if (args.verbose) console.log(`  missed    ${clip}: stored ${yt}`);
      }
    }
    const extra = [...found].filter(([clip]) => !stored.has(clip));
    for (const [clip, yt] of extra) console.log(`  NEW       ${clip} -> ${yt}`);
    console.log(
      `check: ${stored.size} stored links: ${same} re-found, ${parked} sent to staff, ${missed} not found, ${other} DIFFERENT; ` +
        `${extra.length} new links; full plan ${summarizePlan(plan)}`,
    );
    return;
  }

  const shapes = new Map(rows.map((r) => [siteClipFrom(r).id, String(r["youtubeOrientation"] ?? "")]));
  const plan = planYoutubeSync(uploads.videos, uploads.complete, clips, now, shapes);
  const titles = new Map(uploads.videos.map((v) => [v.id, v.title]));
  for (const l of plan.link) console.log(`  link    ${l.clipId} -> ${l.youtubeId} (${l.orientation}, ${l.score}) "${titles.get(l.youtubeId) ?? ""}"`);
  for (const u of plan.unsure) console.log(`  unsure  ${u.clipId} ?  ${u.youtubeId} (${u.score}) "${titles.get(u.youtubeId) ?? ""}"`);
  for (const v of plan.create) console.log(`  create  yt-${v.id} (${v.orientation}, ${v.durationSec ?? "?"}s) "${v.title}"`);
  for (const r of plan.retire) console.log(`  retire  ${r.clipId}: ${r.reason}`);
  for (const u of plan.unlink) console.log(`  unlink  ${u.clipId} (was ${u.youtubeId})`);
  for (const s of plan.reshape) console.log(`  reshape ${s.clipId} -> ${s.orientation}`);
  for (const c of plan.clearCandidate) console.log(`  clear   ${c}`);
  console.log(`youtube-sync: plan ${summarizePlan(plan)}`);
  if (!args.apply) {
    console.log("youtube-sync: dry run, nothing written; rerun with --apply");
    return;
  }
  const counts = await applyYoutubeSync(table, plan, rows, now);
  console.log(`youtube-sync: applied ${JSON.stringify(counts)}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
