# Content foundation

How a clip becomes a tagged, credited, rights-typed asset without a person
touching it, and what a person does when the pipeline cannot decide. This is
the operator's view of the enrichment pass.

## The rule that makes it safe

- `source` on a content row is what the source said, verbatim. Adapters write
  it once. Nothing else edits it.
- Every derived field (title, description, summary, keywords, sport, school,
  contentType, athlete credit, rights defaults, QC) is recomputed from
  `source` by `backend/src/lib/enrich.ts`. The pass can run again at any time.
- A field named in `overrides` was set by a person and is never recomputed.
  Admin edits record overrides for the fields whose value changed;
  `clearOverrides` hands a field back to the pass.

## What runs, and when

| Time (UTC) | Job | Does |
|---|---|---|
| hourly, before :30 | dashboard pulls | owned and collab posts from Instagram |
| 06:15 | `roster-import` | dashboard ambassadors → Profile rows (handle, school, sport, campus, year, cohort, previous handles). Imported profiles are `athlete` only; the ambassador flag stays a staff decision. |
| hourly at :30 | `ingest-social` | mirrors new video posts, then runs the enrichment pass on each with the roster loaded once per run |
| on edit | admin content upsert | records overrides, bumps `syndicationUpdatedAt`, re-stamps QC and the syndication index |

## What the pass derives

| Field | From | Confidence |
|---|---|---|
| title, description, summary, keywords | caption cleanup (handles, hashtags, emoji stripped; first sentence; word-boundary cap) | deterministic |
| title, when the caption has fewer than two words | the title ladder in `titleFor()`: the credited athlete, then a one-word caption (shorthand like "DITL" spelled out), then the creator's handle with school and sport, then school, sport and format ("Duke Soccer Media Day"), then the channel's people ("Duke’s Athletes"). Never a generic "New on …" line. `titleSource` on the row records the rung | deterministic; every rung but the caption adds the `title needs writing` queue reason until staff save a title in the admin library |
| athleteId, featuredAthleteIds | author handle and caption mentions matched to profiles by current or previous handle; our own accounts are never people | deterministic; unmatched handles go to `unresolvedHandles` |
| school | credited athlete's school, else the campus channel's school (`ACCOUNT_SCHOOLS`) | deterministic |
| sport | the sport on screen: a sport hashtag (0.8), else caption words (0.5), else the credited athlete's roster sport as a weak hint (0.4) | scored |
| athlete credit | a real profile takes the credit only when it has a name, a school and a sport; otherwise the channel keeps it and the person is still recorded in featuredAthleteIds with an `athlete profile incomplete` queue reason | deterministic |
| contentType, contentTypes | hashtag and caption signals per type (0.9 / 0.6) | scored; below 0.9 Claude's verdict wins when the row has one |
| schools, sports, athleteSport, categories, brands, setting, moods, safety | the Claude tagging pass, merged under the rules below | per tag, in `tagSources` |
| rights.status, rights.music | defaults by origin (`source.kind`), set by rule in `rightsDefaults()` in `enrich.ts` | recomputed unless a person set the field (`rights.<field>` in overrides) |
| rights.logoCleared | set by rule from the row's school and the block list `POLICY#schools.blockedSchools`; see `enrich.ts` | recomputed unless a person set it |
| qc | per-surface verdict with reasons | recomputed on every write |

Availability windows and the series delay are not enforced; an asset is
available once ingested.

## The Claude tagging pass

Every new clip gets one Claude call during the hourly ingest
(`src/lib/ai-tagging.ts`, `src/lib/enrich-llm.ts`). Claude sees the
caption, the handles, who posted it with their school and sport, the
channel, and the poster image. It returns every tag from the fixed lists in
one structured reply, with a confidence per tag. The model id lives in one
constant, `MODEL` in `enrich-llm.ts`.

The call also accepts what an analysis step can extract from the video:
frames with their timestamps, a timestamped transcript, the audio type and
the clip length (`frames`, `transcript`, `audioType`, `durationSec` on
`TagInput`). The hourly run does not produce these yet, so it still sends
the poster only. `evidence` on the stored verdict records what a clip's
pass was shown, and the tags that need sound or time stay empty without it.

### Rules version

`AI_RULES_VERSION` in `@niltv/types` is the version of the tagging rules:
the prompt plus the merge rules. Each verdict carries the version it was
made under (`rulesVersion`), and the row carries `aiRulesVersion`. A tagged
row with no version is version 1. Bump the constant when a change alters
what a verdict means. The hourly run does not re-tag on a version change;
`backfill-standard.ts --ai --ai-stale` does.

Version 2 changed these rules:

- **College marks replace third-party logos.** `safety.collegeMarks` is
  true when a college logo, wordmark or mascot is on screen, and
  `collegeMarkSchools` names each school. Apparel brands, conferences, the
  NCAA, networks, pro teams and sponsors never set it. The retired
  `thirdPartyLogos` stays parseable on older rows and nothing reads it.
- **The school barrier is a tag, not a hold.** `schoolBlock` on every row
  is `{ blocked, schools }`: `blocked` is true when any school on the clip
  (the poster's, another named or shown, one whose marks are on screen) is
  not on the cleared list. The list is `distributionClearedSchools` on
  `POLICY#schools`, by default Duke only. A clip with no school on it is
  not blocked. Nothing enforces the tag: it does not change eligibility,
  QC or any feed. `rights.logoCleared` and its block list are unchanged
  and are still what the partner rule reads.
- **Only profanity and minors hold a clip.** Music with no speech over it
  (`safety.copyrightedMusic`) adds the `music check` review reason and
  holds nothing.
- **No guessing.** Profanity is judged from the transcript, the on-screen
  text or the caption; music from the audio type. With no transcript or
  audio the flag is `null`. Minors on screen is the one flag set when
  unsure. A version 1 verdict judged these from a still image, so the
  merge keeps only its `minors` answer and a true `profanity`.
- **New tags from an analysed clip:** `hook` (type, the opening words or
  picture, the second it lands), `keyMoments` (up to three, with start,
  end and why), `editNotes` (where to start, what to trim, whether
  captions are burned in, the best poster frame, a note), `onScreenText`
  and `audioType`. They are suggestions and descriptions; nothing edits a
  file. Times beyond the clip's length are dropped.
- **Short posts with no description stay out of the queue.** A clip of 15
  seconds or less whose caption has fewer than two real words keeps its
  safety checks and gets no tagging or title reasons (`isMinorClip`).
- **`multi-sport` is retired on re-tag.** Once Claude has seen a clip, a
  row still carrying it, a staff label included, takes Claude's primary
  sport and lists every sport in `sports`.

- **Stored, then merged.** The reply is validated and stored on the row as
  `aiVerdict`, with `aiTaggedAt` and `aiCaptionHash`. `applyEnrichment`
  merges it on every run, so a re-run never pays twice.
- **Order of authority per tag:** a staff edit (`overrides`), then known
  facts (the credited athlete's school and sport, the campus channel's
  school), then clear rules (a sport hashtag, a content type hashtag at
  0.9), then Claude. `tagSources` records `{source, confidence}` per tag,
  with `source` one of `rule`, `claude` or `staff`.
- **Single fields stay.** `school`, `sport` and `contentType` hold the
  primary values; the lists hold everything.
- **School:** primary is the poster's school (campus channel, or the
  credited athlete's school). Claude only names a primary when there is no
  fact. Other schools are added when the caption names them or the poster
  shows them. A school that is not a campus school or a profile's school is
  a suggestion, not a tag.
- **Sport:** primary only when the clip is about that sport; otherwise
  `none-visible`. Every other sport that appears goes in `sports`.
  `multi-sport` is retired. The credited athlete's own sport is kept in
  `athleteSport` and never claims the clip shows it.
- **Suggestions:** a sport, content type, Timeless Category, setting or
  school that is not on a list lands in `aiSuggestions` for staff and is
  never applied.
- **When a clip is sent:** once when new; again only when its caption hash
  changes. Never-tagged clips posted on or after the stage's start date
  (`AI_TAG_SINCE`, context `niltv:aiTagSince:{stage}`, default 2026-12-01)
  are picked up by the hourly run. Older clips are the backfill's job.
- **Cost control:** batches of four clips, the vocabulary as a cached
  system prompt, at most `AI_TAG_MAX_PER_RUN` (24) clips per run, and no new
  batch with under 150 s left on the Lambda clock. Leftovers carry no
  `aiTaggedAt` and are picked up next run.
- **Never fails ingest.** A missing key, an API error or a refusal is
  logged (`ai-tagging: ...`) and the run carries on. A refused clip is
  stamped as tried so it is not paid for every hour.
- **Frames:** the poster is the only frame for now. The Lambda cannot
  decode video, so more frames need an extraction step outside it.

### Review rules

Added to `qc.reasons` (the queue):

- `low confidence school|sport|content type`: a primary tag under 0.6 on a
  row Claude has tagged. Rows the pass has not reached keep today's queue.
- `content type other`
- `new value suggested`: Claude proposed an off-list value.
- `music check`: the audio is music with no speech over it. The clip stays
  eligible.
- `safety flag: profanity|minors on screen`: added by the eligibility
  rule, so the clip also stays off the partner feed. QC marks it `needs-review` for partners, not
  `needs-rights`. A person clears it by setting `safety` (recorded as the
  `safety` override).

### Operator notes: the Anthropic key

The ingest function reads `ANTHROPIC_API_KEY_PARAM`, by default
`/niltv/{stage}/anthropic-api-key` (context
`niltv:anthropicKeyParam:{stage}` overrides it), with decryption, and has
`ssm:GetParameter` on it. Until the parameter exists every run logs
`ai-tagging: skipped for N clip(s): key parameter ... unreadable` and tags
nothing. Storing the key turns the pass on at the next run; no deploy is
needed once the stack has the variable.

```
aws ssm put-parameter --name /niltv/dev/anthropic-api-key --type SecureString --value "<Anthropic API key>"
```

A run that tagged clips logs
`ai-tagging: <n> tagged, <r> refused, <f> failed, <d> left for next run, <w> rows written; tokens in=... out=... cacheRead=...`.

## The queue

`qc.reasons` on each row is the queue. `scripts/readiness-report.ts` totals it
per surface and per partner. It is cleared with
`scripts/import-overrides.ts` (a CSV of ids and the fields a person decided) or
through admin, which records the same overrides.

## Library sync to the dashboard

After each hourly ingest run, `src/lib/library-sync.ts` sends the dashboard a
full snapshot of the library with its labels (`POST /api/library/sync`, body
`DashboardLibrarySync` in `@niltv/types`, snake_case because it mirrors the
dashboard's endpoint). The dashboard joins it to its Instagram view counts by
`ig_post_id`. Only public `/video/*` URLs and labels leave; the rights record
does not. Rows missing from the snapshot (tombstones) are marked removed there.

- Flag: context `niltv:librarySync:{stage}` sets `LIBRARY_SYNC_ENABLED` on the
  ingest function. On in dev, off in prod until the dashboard endpoint ships.
- Target: `LIBRARY_SYNC_URL`, the stage's own dashboard (dev posts to
  `https://api-dev.niltv.com`, prod to `https://api.niltv.com`; override with
  context `niltv:dashboardApiUrl:{stage}`). It is separate from
  `DASHBOARD_API_URL`, which still reads prod brand posts in every stage. The
  dev dashboard must serve the endpoint before the dev sync does anything.
  Each stage sends `stage` in the body; the dashboard should scope removals to
  rows of the same stage.
- Key: `LIBRARY_SYNC_API_KEY_PARAM`, an SSM SecureString holding the target
  dashboard's API key. The dev and prod dashboards take different keys, so
  this is separate from `DASHBOARD_API_KEY_PARAM` (the prod key used for brand
  reads). Dev reads `/niltv/dev/dashboard-dev-api-key`; prod reuses
  `/niltv/prod/dashboard-api-key`. Override with context
  `niltv:librarySyncKeyParam:{stage}`; the stack grants `ssm:GetParameter` on
  whichever name it uses.
- Tags: each item carries `schools`, `sports`, `brands` (names), `setting`,
  `moods`, `school_blocked` with `blocked_schools`, and `safety` (`college_marks`, `profanity`, `third_party_logos` (retired, always null),
  `copyrighted_music`, `minors`; null when unchecked) next to the single
  `sport` and `school`, and `categories` holds the Timeless Categories.
  Rows tagged before the lists existed send their single value as a
  one-item list.
- Body: plain JSON, never compressed, since the dashboard does not
  decompress. The log line carries `bytes=` so the payload can be checked
  against the proxy's request size limit.
- A failed sync is logged (`library-sync: status=failed ...`) and the run
  carries on. A missing or unreadable key parameter is a failed sync naming
  the parameter, not a failed run. Above 5000 rows the sync skips rather than
  truncate, since a partial full snapshot would mark the rest removed.
- Contract fixture for the dashboard's tests:
  `backend/test/fixtures/dashboard-library-sync.sample.json`, produced by the
  mapping code. Regenerate after a mapping change with
  `UPDATE_FIXTURES=1 npx vitest run src/lib/library-sync.test.ts` in `backend/`.

### Operator notes: dev sync key

A maintainer step, done once before the dev sync can work. Until it is done,
every dev run logs `library-sync: status=failed ... error="library sync key
/niltv/dev/dashboard-dev-api-key unreadable (ParameterNotFound ...)"`.

1. Create the parameter in the account and region the stacks use, with the
   dev dashboard's API key as the value. Never put the key in git, a ticket
   or a chat.

   ```
   aws ssm put-parameter --name /niltv/dev/dashboard-dev-api-key --type SecureString --value "<dev dashboard API key>"
   ```

2. Deploy `niltv-dev-ingest` so the function gets the new env var and grant.
3. Check the key is accepted with a read-only call before waiting for the
   schedule. 200 means the key works. 401 or 403 means it was refused.

   ```
   curl -s -o /dev/null -w "%{http_code}\n" https://api-dev.niltv.com/api/library/status -H "X-API-Key: <dev dashboard API key>"
   ```

4. Invoke the dev ingest function (or wait for :30) and read its log for
   `library-sync: status=sent items=<n> bytes=<b> received=<n> ...`. If it says
   `status=failed ... HTTP 413`, `bytes` has outgrown the proxy limit.

Prod needs no new parameter while it reuses the brand key. If the prod
dashboard ever takes a different key, create a new parameter and point
`niltv:librarySyncKeyParam:prod` at it.

## Bringing the library up to standard

```
cd backend
npx tsx scripts/backfill-standard.ts --stage dev --roster --sheet <roster.csv> --taxonomy <taxonomy.csv> --report backfill-dev.json
npx tsx scripts/backfill-standard.ts --stage dev --roster --sheet <roster.csv> --taxonomy <taxonomy.csv> --apply
npx tsx scripts/readiness-report.ts --stage dev
```

Dry run first. The report carries the accuracy of the automatic sport and
content-type verdicts against the taxonomy sheet before the sheet's
labels are applied as overrides; that number is what future clips can be
trusted to. Prod needs `--confirm-prod`.

The Claude tagging pass for clips the hourly run did not reach:

```
npx tsx scripts/backfill-standard.ts --stage dev --ai --since 2026-10-01            # dry run: counts and estimated tokens
npx tsx scripts/backfill-standard.ts --stage dev --ai --since 2026-10-01 --apply    # tags and writes; needs ANTHROPIC_API_KEY
```

`--ai` takes rows with no `aiTaggedAt` (add `--ai-stale` for rows tagged
under older rules too, or `--ai-retag` for all rows);
`--since YYYY-MM-DD` limits the scan to rows posted on or after that day.
The dry run prints the row count and an estimate of input and output
tokens and dollars. Posters are fetched from the stage's CloudFront domain
in `cdk.json`.

## Vocabularies

`Sport`, `ContentType`, `TimelessCategory`, `ContentSetting` and
`ContentMood` in `types/src/primitives.ts` are the controlled lists; `Sport`
and `ContentType` were seeded from the taxonomy sheet. Adding a value is a types change plus
a rule in `enrich.ts`; nothing else needs to know.
