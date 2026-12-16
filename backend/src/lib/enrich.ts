/**
 * Enrichment (content foundation) — the pure functions that turn what a
 * source said into what we show and how we classify it. Every function here
 * is deterministic over the row's `source` group plus the context it is
 * handed (profiles, policy), so the whole pass can be re-run at any time.
 *
 * Two rules make re-running safe:
 *   1. `source` is never written here. Adapters write it once.
 *   2. A field named in `row.overrides` is never touched. A person set it.
 *
 * Runs at ingest (ingest-social, the archive importer, uploads) and in the
 * library backfill. Claude's stored verdict (`aiVerdict`, written by the
 * tagging pass in ai-tagging.ts) is merged here on every run, below staff
 * edits, known facts and clear rules: see `applyEnrichment`.
 */
import {
  AI_RULES_VERSION,
  type AiSuggestion,
  AiTagVerdict,
  ContentQc,
  ContentRights,
  type ContentType,
  type SchoolBlock,
  type Sport,
  TAGGABLE_SPORTS,
  type TagProvenance,
  TITLE_NEEDS_WRITING,
  YOUTUBE_MATCH_UNSURE,
} from "@niltv/types";
import type { Item } from "./shape";
import { baseEligibility, SAFETY_REASON, cleanDescription, cleanTitle, resolveSyndicationFiles, titleCandidate, titleWords } from "./syndication";

/* ── Text extraction ──────────────────────────────────────────────────────── */

const HANDLE = /(?:^|[^\w.])@([a-z0-9][a-z0-9._]{0,29})/gi;
const HASHTAG = /#([\p{L}\p{N}_]+)/gu;

/** Lowercased handles mentioned in a caption, without the @, deduplicated, in order. */
export function extractHandles(text: string | undefined): string[] {
  const out: string[] = [];
  for (const match of (text ?? "").matchAll(HANDLE)) {
    const handle = (match[1] ?? "").toLowerCase().replace(/\.+$/, "");
    if (handle && !out.includes(handle)) out.push(handle);
  }
  return out;
}

/** Lowercased hashtags without the #, deduplicated, in order. */
export function extractHashtags(text: string | undefined): string[] {
  const out: string[] = [];
  for (const match of (text ?? "").matchAll(HASHTAG)) {
    const tag = (match[1] ?? "").toLowerCase();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/* ── Sport ────────────────────────────────────────────────────────────────── */

/** Roster strings ("Women's Soccer", "Track & Field", "XC") → vocabulary. */
const SPORT_ALIASES: Array<[Sport, RegExp]> = [
  ["baseball", /\bbaseball\b/i],
  ["softball", /\bsoftball\b/i],
  ["basketball", /\bbasketball\b|\b[wm]bb\b|\bhoops\b/i],
  ["football", /\bfootball\b/i],
  ["soccer", /\bsoccer\b|\bfutbol\b/i],
  ["lacrosse", /\blacrosse\b|\blax\b/i],
  ["volleyball", /\bvolleyball\b/i],
  ["track-field", /\btrack\b|\bfield\b.*\btrack\b|\bsprint(er|s)?\b|\bhurdle|\bjavelin|\bpole ?vault|\bt&f\b|\btrackandfield/i],
  ["cross-country", /\bcross[- ]?country\b|\bxc\b/i],
  ["swim-dive", /\bswim|\bdiv(e|ing)\b/i],
  ["tennis", /\btennis\b/i],
  ["golf", /\bgolf\b/i],
  ["fencing", /\bfencing\b|\bfencer\b/i],
  ["cheer-dance", /\bcheer|\bdance\b/i],
  ["ice-hockey", /\bice hockey\b|\bhockey\b(?![- ]?field)/i],
  ["field-hockey", /\bfield hockey\b/i],
  ["rowing", /\browing\b|\bcrew\b/i],
  ["gymnastics", /\bgymnast/i],
  ["wrestling", /\bwrestl/i],
  ["ultimate-frisbee", /\bultimate\b|\bfrisbee\b/i],
  ["esports", /\besports?\b|\bgaming\b/i],
];

/** A roster sport string → vocabulary value, or undefined when it matches nothing. */
export function normalizeSport(value: string | undefined): Sport | undefined {
  if (!value) return undefined;
  for (const [sport, re] of SPORT_ALIASES) if (re.test(value)) return sport;
  return undefined;
}

/** Hashtags → sport. Only tags that name the sport count; team hashtags carry too much noise. */
const SPORT_TAGS: Array<[Sport, RegExp]> = [
  ["baseball", /^(baseball|collegebaseball|ncaabaseball|d1baseball)$/],
  ["softball", /^(softball|collegesoftball|ncaasoftball)$/],
  ["basketball", /^(basketball|collegebasketball|ncaabasketball|wbb|mbb|hoops|ncaawbb|ncaambb)$/],
  ["football", /^(football|collegefootball|cfb|ncaafootball)$/],
  ["soccer", /^(soccer|collegesoccer|ncaasoccer|soccergirl|soccerboy|womenssoccer|menssoccer)$/],
  ["lacrosse", /^(lacrosse|lax|collegelacrosse|ncaalax|ncaalacrosse|womenslacrosse|menslacrosse)$/],
  ["volleyball", /^(volleyball|collegevolleyball|ncaavolleyball)$/],
  ["track-field", /^(track|trackandfield|tracknation|sprinter|hurdles|d1track|ncaatrack|running)$/],
  ["cross-country", /^(crosscountry|xc|xcrunning|d1xc)$/],
  ["swim-dive", /^(swim|swimming|swimmer|diving|collegeswimming)$/],
  ["tennis", /^(tennis|collegetennis|ncaatennis|\w+tennis)$/],
  ["golf", /^(golf|collegegolf|ncaagolf)$/],
  ["fencing", /^(fencing|fencer|ncaafencing)$/],
  ["cheer-dance", /^(cheer|cheerleading|dance|danceteam)$/],
  ["ice-hockey", /^(hockey|icehockey|collegehockey)$/],
  ["field-hockey", /^(fieldhockey)$/],
  ["rowing", /^(rowing|crew)$/],
  ["gymnastics", /^(gymnastics|gymnast)$/],
  ["wrestling", /^(wrestling|wrestler)$/],
];

export interface SportVerdict {
  sport?: Sport;
  /** 0.8 = sport hashtag, 0.5 = caption words, 0.4 = the credited athlete's roster sport, 0 = nothing */
  confidence: number;
  via: "hashtag" | "caption" | "athlete" | "none";
}

/**
 * `sport` means the sport on screen, which is what the taxonomy labels and
 * what a viewer filters by. A hashtag or the caption says that directly; the
 * credited athlete's roster sport is only a hint (a football player's
 * meal-prep vlog shows no sport at all), so it ranks last and low. The
 * athlete's own sport is always available from the profile for facets that
 * want it.
 */
export function inferSport(caption: string | undefined, athleteSport?: string): SportVerdict {
  for (const tag of extractHashtags(caption)) {
    for (const [sport, re] of SPORT_TAGS) if (re.test(tag)) return { sport, confidence: 0.8, via: "hashtag" };
  }
  const words = (caption ?? "").replace(HASHTAG, " ");
  const fromWords = normalizeSport(words);
  if (fromWords) return { sport: fromWords, confidence: 0.5, via: "caption" };
  const fromAthlete = normalizeSport(athleteSport);
  if (fromAthlete) return { sport: fromAthlete, confidence: 0.4, via: "athlete" };
  return { confidence: 0, via: "none" };
}

/* ── Content type ─────────────────────────────────────────────────────────── */

/** Signals per type: [hashtag pattern, caption pattern]. Hashtags outweigh words. */
const TYPE_SIGNALS: Array<[ContentType, RegExp, RegExp]> = [
  ["gear-haul", /^(gearhaul|haul|unboxing|gear)$/, /\b(gear haul|unboxing|new gear|shoutout to .* for the)\b/i],
  ["what-i-eat", /^(whatieat|whatieatinaday|mealprep|fuel|foodie|cooking)$/, /\bwhat i eat\b|\bmeal prep\b|\bbest tasting meal\b/i],
  ["ditl-vlog", /^(ditl|dayinthelife|dayinmylife|vlog|dailyvlog|dayinthelifevlog)$/, /\bday in (my|the) life\b|\bvlog\b|\bday of my life\b/i],
  ["training-workout", /^(training|workout|grind|lift|liftingweights|gym|practice|drills|conditioning)$/, /\b(workout|training|practice|lift(ing)?|grind|drills|conditioning|reps|stacking good days)\b/i],
  ["recovery", /^(recovery|recoveryday|icebath|mobility|rehab|physicaltherapy)$/, /\b(recovery|ice bath|mobility|rehab|physical therapy)\b/i],
  ["game-day", /^(gameday|matchday|raceday|meetday)$/, /\b(game ?day|match ?day|race ?day|meet ?day)\b/i],
  ["media-day", /^(mediaday|photoshoot|mediaday\d*)$/, /\bmedia day\b|\bphoto ?shoot\b/i],
  ["grwm-fitcheck", /^(grwm|fitcheck|ootd|outfit|getreadywithme)$/, /\bget ready with me\b|\bfit check\b|\boutfit\b/i],
  ["hype-announcement", /^(announcement|welcome|committed|signed|newmember|hype|letsgo|comingsoon|dropping)$/, /\b(welcome|announc|excited to|proud to|committed|signing|coming soon|stay tuned|dropping)\b/i],
  ["celebration-highlight", /^(highlights?|champions?|winner|victory|clutch|goal|homerun|touchdown|pr|personalrecord)$/, /\b(highlight|champion|we won|victory|clutch|personal record|new pr|game winner)\b/i],
  ["interview-podcast", /^(podcast|interview|episode|conversation|qanda)$/, /\b(podcast|interview|episode \d+|sit(s)? down with)\b/i],
  ["team-qa", /^(qanda|q&a|teamqa|askme|questionoftheday)$/, /\bq ?& ?a\b|\bquestion of the day\b|\bask(ing)? (the|my) (team|teammates)\b/i],
  ["singing-audition", /^(singing|audition|cover|nilstar|rapstar|karaoke|acoustic)$/, /\b(singing|audition|cover of|karaoke|acoustic|sing)\b/i],
  ["skit-humor", /^(skit|comedy|funny|humor|pov|relatable|meme)$/, /\bpov\b|\bskit\b|\bwhen (your|the) (coach|teammate)\b|\brelatable\b|\biykyk\b/i],
  ["travel-road", /^(roadtrip|travel|awaygame|ontheroad|busride|flight)$/, /\b(road trip|away game|on the road|bus ride|travel day)\b/i],
  ["micd-up", /^(micdup|micd|wired)$/, /\bmic'?d up\b|\bmicd up\b/i],
  ["bts", /^(bts|behindthescenes|onset)$/, /\bbehind the scenes\b|\bon set\b/i],
  ["brand-sponsored", /^(ad|sponsored|partner|ambassador|brandpartner|collab|paidpartnership)$/, /\bpaid partnership\b|\b#ad\b|\bsponsored\b|\buse code\b|\bpromo code\b|\bthank(s| you) to .* for\b/i],
];

export interface TypeVerdict {
  contentType?: ContentType;
  secondary: ContentType[];
  /** 0.9 hashtag hit, 0.6 caption hit, 0 nothing; more hits do not raise it */
  confidence: number;
}

export function inferContentType(caption: string | undefined): TypeVerdict {
  const tags = extractHashtags(caption);
  const words = (caption ?? "").replace(HASHTAG, " ");
  const scores = new Map<ContentType, number>();
  for (const [type, tagRe, wordRe] of TYPE_SIGNALS) {
    let score = 0;
    if (tags.some((tag) => tagRe.test(tag))) score += 0.9;
    if (wordRe.test(words)) score += 0.6;
    if (score > 0) scores.set(type, score);
  }
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return { secondary: [], confidence: 0 };
  const [top, topScore] = ranked[0]!;
  return {
    contentType: top,
    secondary: ranked.slice(1, 3).map(([type]) => type),
    confidence: topScore >= 0.9 ? 0.9 : 0.6,
  };
}

/* ── Editorial ────────────────────────────────────────────────────────────── */

export interface Editorial {
  title: string;
  description: string;
  summary: string;
  keywords: string[];
}

/** Title, description, summary and keywords from the raw caption. Pure; overridable. */
export function deriveEditorial(caption: string | undefined, fallbackTitle: string): Editorial {
  const title = cleanTitle(caption ?? "", fallbackTitle);
  const description = cleanDescription(caption ?? "");
  const summary = description.length > 160 ? `${description.slice(0, 157).replace(/\s+\S*$/, "")}…` : description;
  return { title, description, summary: summary || title, keywords: extractHashtags(caption).slice(0, 10) };
}

/* ── Title ladder ─────────────────────────────────────────────────────────── */

/**
 * Where a derived title came from. `caption` is the creator's own line;
 * `staff` is a person's title (an override). Every other source is a rule's
 * best guess, and the clip waits in the staff queue until someone writes one.
 */
export type TitleSource = "caption" | "athlete" | "caption-word" | "creator" | "school-sport" | "channel" | "staff";

/** Title sources that a rule produced, not a person or the caption. */
export const RULE_TITLE_SOURCES: ReadonlySet<string> = new Set(["athlete", "caption-word", "creator", "school-sport", "channel"]);

/** The QC reason that puts a rule-made title in the staff queue (defined in the contract). */
export { TITLE_NEEDS_WRITING };

/**
 * The generic fallback earlier versions of the pass wrote. It claims a clip
 * is new whatever its age, so it is never produced now and never read back
 * as if it were a caption.
 */
export const LEGACY_FALLBACK_TITLE = /^new on\b/i;

/** Creator shorthand that reads as a title once spelled out. */
const SHORTHAND: Readonly<Record<string, string>> = {
  bts: "Behind the Scenes",
  diml: "Day in My Life",
  ditl: "Day in the Life",
  grwm: "Get Ready With Me",
  ootd: "Outfit of the Day",
  qotd: "Question of the Day",
  wieiad: "What I Eat in a Day",
};

/** Sports as they read in a title ("Duke Swim & Dive"). Classifier buckets have no name. */
const SPORT_TITLE: Readonly<Partial<Record<Sport, string>>> = {
  baseball: "Baseball",
  basketball: "Basketball",
  "cheer-dance": "Cheer & Dance",
  "cross-country": "Cross Country",
  esports: "Esports",
  fencing: "Fencing",
  "field-hockey": "Field Hockey",
  football: "Football",
  golf: "Golf",
  gymnastics: "Gymnastics",
  "ice-hockey": "Hockey",
  lacrosse: "Lacrosse",
  rowing: "Rowing",
  soccer: "Soccer",
  softball: "Softball",
  "swim-dive": "Swim & Dive",
  tennis: "Tennis",
  "track-field": "Track & Field",
  "ultimate-frisbee": "Ultimate",
  volleyball: "Volleyball",
  wrestling: "Wrestling",
};

/** Content types that name a recognisable format. Skits, hype and sponsored posts say nothing on a card. */
const TYPE_TITLE: Readonly<Partial<Record<ContentType, string>>> = {
  bts: "Behind the Scenes",
  "celebration-highlight": "Highlights",
  "ditl-vlog": "Day in the Life",
  "game-day": "Game Day",
  "gear-haul": "Gear Haul",
  "grwm-fitcheck": "Fit Check",
  "interview-podcast": "Interview",
  "media-day": "Media Day",
  "micd-up": "Mic'd Up",
  recovery: "Recovery",
  "singing-audition": "Audition",
  "team-qa": "Q&A",
  "training-workout": "Training",
  "travel-road": "On the Road",
  "what-i-eat": "What I Eat",
};

/**
 * A caption whose first line is one real word ("MVP.", "gainz", "DITL 🧡"):
 * that word, with creator shorthand spelled out. Undefined when the line has
 * more words, or the word has fewer than two letters ("3…2…1…").
 */
export function captionWord(caption: string | undefined): string | undefined {
  const words = titleWords(titleCandidate(caption ?? ""));
  if (words.length !== 1) return undefined;
  const word = (words[0] ?? "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if ((word.match(/\p{L}/gu) ?? []).length < 2 || word.length > 40) return undefined;
  return SHORTHAND[word.toLowerCase()] ?? word;
}

export interface TitleInputs {
  /** the source caption (or the row's description when the source has none) */
  caption?: string;
  /** the credited athlete, only when the profile is complete */
  athleteName?: string;
  athleteSchool?: string;
  /** the post's author when it is a person: not one of our accounts, not a team handle */
  creatorHandle?: string;
  school?: string;
  sport?: string;
  contentType?: string;
  channelName: string;
  /** the campus channel's school ("Duke" for TrueBlue TV); absent on network channels */
  accountSchool?: string;
}

/**
 * The title for a clip, from the most specific thing we know:
 *   1. the caption's first line when two or more words survive cleanup
 *   2. the credited athlete: "Jordan Rivera, Example State: Example State TV"
 *   3. a one-word caption: "MVP", "Day in the Life" (from "DITL")
 *   4. the creator's handle, with school and sport: "@jordan.rivera, Duke Soccer"
 *   5. school, sport and format: "Duke Soccer Media Day"
 *   6. the channel's people: "Duke’s Athletes", or "NIL TV Athletes"
 * Every rung but the first is flagged for a person to write a real title.
 */
export function titleFor(inputs: TitleInputs): { title: string; source: TitleSource } {
  const line = titleCandidate(inputs.caption ?? "");
  if (titleWords(line).length >= 2) return { title: line, source: "caption" };
  if (inputs.athleteName) {
    const credit = inputs.athleteSchool ? `${inputs.athleteName}, ${inputs.athleteSchool}` : inputs.athleteName;
    return { title: `${credit}: ${inputs.channelName}`, source: "athlete" };
  }
  const word = captionWord(inputs.caption);
  if (word) return { title: word, source: "caption-word" };
  const sport = inputs.sport ? SPORT_TITLE[inputs.sport as Sport] : undefined;
  const format = inputs.contentType ? TYPE_TITLE[inputs.contentType as ContentType] : undefined;
  if (inputs.creatorHandle) {
    const label = [inputs.school, sport].filter(Boolean).join(" ");
    return { title: label ? `@${inputs.creatorHandle}, ${label}` : `@${inputs.creatorHandle}`, source: "creator" };
  }
  if (inputs.school && (sport || format)) return { title: [inputs.school, sport, format].filter(Boolean).join(" "), source: "school-sport" };
  return { title: inputs.accountSchool ? `${inputs.accountSchool}’s Athletes` : `${inputs.channelName} Athletes`, source: "channel" };
}

/* ── People ───────────────────────────────────────────────────────────────── */

export interface AthleteResolution {
  /** the primary credit, when a real profile matched */
  athleteId?: string;
  featuredAthleteIds: string[];
  unresolvedHandles: string[];
}

/**
 * Handles that are not people and must never reach the review queue: team
 * and programme accounts, coaches, athletics departments. A policy list
 * (ctx.ignoreHandles) extends this; the pattern catches the common shapes
 * ("dukebase", "dukewlax", "coachsmith12", "unc_athletics").
 */
const NON_PERSON_HANDLE =
  /coach|athletics|official|university|college|media|network|brands?$|gear|apparel|nutrition|sports$|_tv$|tv$|^(duke|unc|ncsu|nd|wake|vandy|vu|msu|tamu|baylor|cuse|syracuse|bu|aggie|tarheel|bluedevil|wolfpack|irish|commodore|bulldog|bear|orange|deacon)s?[._-]?(base|softball|w?lax|m?lax|lacrosse|w?bb|m?bb|hoops|fb|football|w?soc|m?soc|soccer|track|xc|w?ten|m?ten|tennis|w?golf|m?golf|vb|volleyball|swim|dive|fencing|rowing|crew|wrestling|gym|cheer|dance|hockey|fh)[._-]?(ball|team|official)?$/i;

export const isPersonHandle = (handle: string, ignore?: ReadonlySet<string>): boolean =>
  !(ignore?.has(handle) ?? false) && !NON_PERSON_HANDLE.test(handle);

/**
 * Author handle first, then caption mentions, matched against real profiles
 * by current or previous handle. Our own account handles are never people,
 * and neither are team, programme or coach handles (see isPersonHandle).
 */
export function resolveAthletes(
  source: { authorHandle?: string; caption?: string },
  profilesByHandle: ReadonlyMap<string, Item>,
  ownAccounts: ReadonlySet<string>,
  ignoreHandles?: ReadonlySet<string>,
): AthleteResolution {
  const candidates: string[] = [];
  if (source.authorHandle) candidates.push(source.authorHandle.toLowerCase());
  for (const handle of extractHandles(source.caption)) if (!candidates.includes(handle)) candidates.push(handle);
  const featured: string[] = [];
  const unresolved: string[] = [];
  for (const handle of candidates) {
    if (ownAccounts.has(handle)) continue;
    // A known profile is a person whatever its handle looks like; only
    // unknown handles are screened before they reach the queue.
    if (!profilesByHandle.has(handle) && !isPersonHandle(handle, ignoreHandles)) continue;
    const profile = profilesByHandle.get(handle);
    if (profile && typeof profile["id"] === "string") {
      if (!featured.includes(profile["id"])) featured.push(profile["id"]);
    } else {
      unresolved.push(handle);
    }
  }
  return { ...(featured[0] ? { athleteId: featured[0] } : {}), featuredAthleteIds: featured, unresolvedHandles: unresolved };
}

/**
 * A profile the app may show as the creator credit: a real name (not a
 * stylized "J a y"), a school and a sport. The roster sync creates rows with
 * whatever the dashboard has, and an incomplete row must not replace the
 * channel credit on a card until it is finished — the person is still
 * recorded in featuredAthleteIds, and the gap is a queue reason.
 */
export function isCompleteProfile(profile: Item | undefined): boolean {
  if (!profile) return false;
  const name = typeof profile["name"] === "string" ? profile["name"].trim() : "";
  const spacedLetters = /^(\S\s)+\S$/.test(name);
  return name.length >= 3 && !spacedLetters && typeof profile["school"] === "string" && profile["school"].length > 0 && typeof profile["sport"] === "string" && profile["sport"].length > 0;
}

/** Index profiles by every handle they have carried, lowercased. */
export function profilesByHandle(profiles: readonly Item[]): Map<string, Item> {
  const map = new Map<string, Item>();
  for (const profile of profiles) {
    const handle = typeof profile["handle"] === "string" ? profile["handle"].toLowerCase().replace(/^@/, "") : "";
    if (handle) map.set(handle, profile);
    if (Array.isArray(profile["previousHandles"])) {
      for (const prev of profile["previousHandles"] as unknown[]) {
        if (typeof prev === "string" && prev && !map.has(prev.toLowerCase())) map.set(prev.toLowerCase(), profile);
      }
    }
  }
  return map;
}

/* ── Rights ───────────────────────────────────────────────────────────────── */

/**
 * School marks count as cleared unless the school is on `blockedSchools`, the
 * opt-out list on POLICY#schools. A row with no school association has no
 * marks question at all.
 */
export interface SchoolPolicy {
  /** display names of schools whose marks are blocked from syndication */
  blockedSchools: string[];
  /**
   * Schools cleared for distribution outside our own surfaces
   * (`distributionClearedSchools` on POLICY#schools). Absent means the
   * default list. It only feeds the `schoolBlock` tag, which nothing enforces.
   */
  distributionClearedSchools?: string[];
}

/** The schools cleared for outside distribution when the policy row names none. */
export const DEFAULT_DISTRIBUTION_CLEARED_SCHOOLS = ["Duke"];

/** POLICY#schools row → the policy the pass reads. A missing row or field falls back to the defaults. */
export function schoolPolicyFrom(row: Item | undefined): SchoolPolicy {
  const list = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.length > 0) : undefined);
  const cleared = list(row?.["distributionClearedSchools"]);
  return { blockedSchools: list(row?.["blockedSchools"]) ?? [], ...(cleared ? { distributionClearedSchools: cleared } : {}) };
}

/** "Duke University" and "duke" are the same school. */
const schoolKey = (name: string): string =>
  name
    .toLowerCase()
    .replace(/\b(the|university|univ\.?|college)\b/g, " ")
    .replace(/\bof\b\s*$/g, " ")
    .replace(/[^a-z0-9&]+/g, " ")
    .trim();

/**
 * The school barrier: is any school on the clip outside the cleared list?
 * A clip with no school on it is not blocked. This is a tag only. It does
 * not change eligibility, QC or any feed.
 */
export function schoolBlockFor(schools: readonly string[], policy: SchoolPolicy): SchoolBlock {
  const cleared = new Set((policy.distributionClearedSchools ?? DEFAULT_DISTRIBUTION_CLEARED_SCHOOLS).map(schoolKey));
  const blocked: string[] = [];
  const seen = new Set<string>();
  for (const school of schools) {
    const key = schoolKey(school);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (!cleared.has(key)) blocked.push(school);
  }
  return { blocked: blocked.length > 0, schools: blocked };
}

/**
 * Rights defaults by origin:
 * - instagram-owned, archive, upload, youtube: status `owned`, music `none`.
 * - instagram-collab: status `licensed`, music `none`.
 * - anything else: no defaults.
 */
export function rightsDefaults(kind: string | undefined): Partial<ContentRights> {
  switch (kind) {
    case "instagram-owned":
    case "archive":
    case "upload":
    case "youtube":
      return { status: "owned", music: "none" };
    case "instagram-collab":
      return { status: "licensed", music: "none" };
    default:
      return {};
  }
}

export const schoolCleared = (school: string | undefined, policy: SchoolPolicy): boolean =>
  !school || !policy.blockedSchools.some((s) => s.toLowerCase() === school.toLowerCase());

/* ── The pass ─────────────────────────────────────────────────────────────── */

export interface EnrichContext {
  profilesByHandle: ReadonlyMap<string, Item>;
  /** our account handles (niltv, truebluetv, …) — never resolved as people */
  ownAccounts: ReadonlySet<string>;
  /** staff-maintained handles that are not people (POLICY#handles.ignore) */
  ignoreHandles?: ReadonlySet<string>;
  /** display name of the row's channel, for the title fallback */
  channelName: string;
  /** the account's school when the channel is a campus node ("Duke" for truebluetv) */
  accountSchool?: string;
  schoolPolicy: SchoolPolicy;
  /** the series row, for inherited rights and the partner rule */
  series?: Item;
  now?: Date;
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Recompute every derived field from `source`, honouring overrides, and stamp
 * the per-surface QC. Returns a new row; the input is not mutated. Fields the
 * pass does not own (files, paths, publish state, GSI keys) pass through.
 */
export function applyEnrichment(row: Item, ctx: EnrichContext): Item {
  const source = isRecord(row["source"]) ? row["source"] : {};
  const overrides = new Set(Array.isArray(row["overrides"]) ? (row["overrides"] as string[]) : []);
  const owned = (field: string) => !overrides.has(field);
  const next: Item = { ...row };

  // People — resolve first; sport and school inherit from the credited athlete.
  const people = resolveAthletes(
    { authorHandle: str(source["authorHandle"]), caption: str(source["caption"]) },
    ctx.profilesByHandle,
    ctx.ownAccounts,
    ctx.ignoreHandles,
  );
  const currentAthlete = str(row["athleteId"]);
  const leadProfile = people.athleteId ? findProfile(ctx, people.athleteId) : undefined;
  const creditReady = isCompleteProfile(leadProfile);
  const pseudoId = str(source["account"]) ? `p-${str(source["account"])}` : undefined;
  if (owned("athleteId")) {
    if (people.athleteId && creditReady) next["athleteId"] = people.athleteId;
    // A credit that resolved to an incomplete profile (or none) falls back to
    // the channel pseudo-profile — including a real id stamped by an earlier
    // run, so a profile that loses its school never leaves a bare name on a card.
    else if (currentAthlete && (currentAthlete.startsWith("p-") || !pseudoId)) next["athleteId"] = currentAthlete;
    else if (pseudoId) next["athleteId"] = pseudoId;
  }
  if (owned("featuredAthleteIds")) next["featuredAthleteIds"] = people.featuredAthleteIds;
  next["unresolvedHandles"] = people.unresolvedHandles;
  next["incompleteProfile"] = people.athleteId && !creditReady ? people.athleteId : undefined;
  const lead = creditReady ? leadProfile : undefined;

  // Classification first: the title ladder reads the school, sport and type.
  // Order of authority per tag: a staff edit (overrides), then known facts
  // and clear rules, then Claude's stored verdict.
  const leadName = str(lead?.["name"]);
  const leadSchool = str(lead?.["school"]);
  const ai = storedVerdict(row["aiVerdict"]);
  const sources: Record<string, TagProvenance> = {};
  const mark = (field: string, source: TagProvenance["source"], confidence: number) => {
    sources[field] = { source, confidence: Math.max(0, Math.min(1, confidence)) };
  };
  for (const field of TAG_FIELDS) if (overrides.has(field)) mark(field, "staff", 1);
  const schoolIndex = knownSchools(ctx);
  const suggestions: AiSuggestion[] = ai ? [...ai.suggestions] : [];

  // School: the poster's school is a fact (the credited athlete's, else the
  // campus channel's). Claude only names a primary when there is no fact.
  const factSchool = leadSchool ?? ctx.accountSchool;
  const aiSchool = !factSchool && ai?.primarySchool ? schoolIndex.get(ai.primarySchool.toLowerCase()) : undefined;
  if (ai?.primarySchool && !factSchool && !aiSchool) suggestions.push({ field: "school", value: ai.primarySchool });
  if (owned("school")) {
    if (factSchool) {
      next["school"] = factSchool;
      mark("school", "rule", 1);
    } else if (aiSchool && ai) {
      next["school"] = aiSchool;
      mark("school", "claude", ai.confidence.school);
    }
  }
  if (owned("schools")) {
    const others: string[] = [];
    // A school whose marks are on screen is a school the clip shows.
    for (const name of [...(ai?.otherSchools ?? []), ...(ai?.collegeMarkSchools ?? [])]) {
      const known = schoolIndex.get(name.toLowerCase());
      if (known) others.push(known);
      else suggestions.push({ field: "school", value: name });
    }
    const schools = uniq([str(next["school"]), ...others]);
    if (schools.length > 0 || ai) next["schools"] = schools;
    if (others.length > 0 && ai) mark("schools", "claude", ai.confidence.school);
    else if (schools.length > 0) mark("schools", sources["school"]?.source ?? "rule", sources["school"]?.confidence ?? 1);
  }

  // Sport: a sport hashtag is a clear rule and names the primary. Otherwise
  // Claude decides whether the clip is ABOUT a sport (null for a vlog or a
  // skit, stored as none-visible). Without a verdict the weaker caption and
  // roster hints stand as before.
  const sport = inferSport(str(source["caption"]), str(lead?.["sport"]));
  // `multi-sport` is retired. Once Claude has looked at the clip, a row still
  // carrying it (a staff label from the taxonomy sheet included) is handed
  // back to the pass: the primary sport and the `sports` list say it better.
  if (ai && row["sport"] === "multi-sport" && overrides.has("sport")) {
    overrides.delete("sport");
    next["overrides"] = [...overrides];
    delete sources["sport"];
  }
  if (owned("sport")) {
    if (sport.via === "hashtag" && sport.sport) {
      next["sport"] = sport.sport;
      mark("sport", "rule", sport.confidence);
    } else if (ai) {
      next["sport"] = ai.primarySport ?? "none-visible";
      mark("sport", "claude", ai.confidence.sport);
    } else if (sport.sport) {
      next["sport"] = sport.sport;
      mark("sport", "rule", sport.confidence);
    }
  }
  if (owned("sports")) {
    const sports = uniq<Sport>([
      str(next["sport"]) as Sport | undefined,
      sport.via === "hashtag" ? sport.sport : undefined,
      ai?.primarySport,
      ...(ai?.otherSports ?? []),
    ]).filter((s) => TAGGABLE.has(s));
    if (sports.length > 0 || ai) next["sports"] = sports;
    if (ai) mark("sports", "claude", ai.confidence.sport);
    else if (sports.length > 0) mark("sports", "rule", sport.confidence);
  }
  // The athlete's own sport is kept apart: a soccer player's cooking video is
  // found under soccer athletes without claiming it shows soccer.
  const athleteSport = normalizeSport(str(leadProfile?.["sport"]));
  if (owned("athleteSport")) {
    if (athleteSport) {
      next["athleteSport"] = athleteSport;
      mark("athleteSport", "rule", 1);
    } else delete next["athleteSport"];
  }

  // Content type: a hashtag hit (0.9) is a clear rule; below that Claude's
  // verdict wins. Secondary types collect every other type either source saw.
  const type = inferContentType(str(source["caption"]));
  if (owned("contentType")) {
    if (type.contentType && (type.confidence >= 0.9 || !ai)) {
      next["contentType"] = type.contentType;
      next["contentTypeConfidence"] = type.confidence;
      mark("contentType", "rule", type.confidence);
    } else if (ai) {
      next["contentType"] = ai.contentType;
      next["contentTypeConfidence"] = ai.confidence.contentType;
      mark("contentType", "claude", ai.confidence.contentType);
    } else {
      next["contentTypeConfidence"] = type.confidence;
    }
    if (owned("contentTypes")) {
      const primary = next["contentType"];
      next["contentTypes"] = uniq<ContentType>([
        ...type.secondary,
        type.contentType,
        ...(ai ? [ai.contentType, ...ai.otherContentTypes] : []),
      ]).filter((t) => t !== primary);
    }
  }

  // Tags only Claude gives. Without a verdict the row keeps what it has.
  if (ai) {
    if (owned("categories")) {
      next["categories"] = ai.categories;
      mark("categories", "claude", ai.confidence.categories);
    }
    if (owned("brands")) {
      next["brands"] = ai.brands;
      mark("brands", "claude", ai.confidence.brands);
    }
    const sponsored = ai.brands.find((b) => b.sponsored);
    if (owned("sponsor") && sponsored) next["sponsor"] = sponsored.name;
    if (owned("setting")) {
      next["setting"] = ai.setting;
      mark("setting", "claude", ai.confidence.setting);
    }
    if (owned("moods")) {
      next["moods"] = ai.moods.slice(0, 2);
      mark("moods", "claude", ai.confidence.moods);
    }
    if (owned("safety")) {
      next["safety"] = safetyFrom(ai);
      mark("safety", "claude", ai.confidence.safety);
    }
    // What only a verdict made with frames, a transcript or audio can say.
    // A poster-only verdict leaves these as they were.
    if (owned("hook") && ai.hook !== undefined) next["hook"] = ai.hook;
    if (owned("keyMoments") && ai.keyMoments !== undefined) next["keyMoments"] = ai.keyMoments;
    if (owned("editNotes") && ai.editNotes !== undefined) next["editNotes"] = ai.editNotes;
    if (owned("onScreenText") && ai.onScreenText !== undefined) next["onScreenText"] = ai.onScreenText;
    if (owned("audioType") && ai.audioType) next["audioType"] = ai.audioType;
    next["aiSuggestions"] = uniqSuggestions(suggestions);
  }

  // The school barrier: every school on the clip (the poster's, any other
  // named or shown, any whose marks are on screen, known to us or not)
  // against the cleared list. Recorded on every clip; enforced nowhere.
  if (owned("schoolBlock")) {
    const onClip = uniq([str(next["school"]), ...strList(next["schools"]), ...(ai?.otherSchools ?? []), ...(ai?.collegeMarkSchools ?? [])]);
    next["schoolBlock"] = schoolBlockFor(onClip, ctx.schoolPolicy);
  }

  // Editorial. A row with no source caption falls back to its description,
  // then its title, but never to an old generic "New on …" title, which
  // would otherwise pass for a caption and stick forever.
  const previousTitle = str(row["title"]);
  const captionText = str(source["caption"]) ?? str(row["description"]) ?? (previousTitle && !LEGACY_FALLBACK_TITLE.test(previousTitle) ? previousTitle : undefined);
  const author = str(source["authorHandle"])?.toLowerCase();
  const ladder = titleFor({
    caption: captionText,
    athleteName: leadName,
    athleteSchool: leadSchool,
    creatorHandle: author && !ctx.ownAccounts.has(author) && isPersonHandle(author, ctx.ignoreHandles) ? author : undefined,
    school: str(next["school"]),
    sport: str(next["sport"]),
    contentType: str(next["contentType"]),
    channelName: ctx.channelName,
    accountSchool: ctx.accountSchool,
  });
  const editorial = deriveEditorial(captionText, ladder.title);
  if (owned("title")) {
    next["title"] = ladder.title;
    next["titleSource"] = ladder.source;
  } else {
    next["titleSource"] = "staff";
  }
  if (owned("description")) next["description"] = editorial.description;
  if (owned("summary")) {
    next["summary"] = ai?.summary || editorial.summary;
    if (ai?.summary) mark("summary", "claude", 1);
  }
  if (owned("keywords")) {
    const aiKeywords = ai?.keywords.slice(0, 10) ?? [];
    next["keywords"] = aiKeywords.length > 0 ? aiKeywords : editorial.keywords;
    if (aiKeywords.length > 0) mark("keywords", "claude", 1);
  }
  next["tagSources"] = sources;

  // Rights: status, music and marks are rules over the origin and the school
  // policy, recomputed on every pass like any other derived field, unless a
  // person decided (admin and import-overrides record `rights.<field>`).
  // Territory, expiry and credit line are only ever set by people and are kept.
  const rights: Record<string, unknown> = isRecord(row["rights"]) ? { ...row["rights"] } : {};
  const defaults = rightsDefaults(str(source["kind"]));
  for (const [key, value] of Object.entries(defaults)) if (owned(`rights.${key}`)) rights[key] = value;
  if (owned("rights.logoCleared")) rights["logoCleared"] = schoolCleared(str(next["school"]), ctx.schoolPolicy);
  next["rights"] = ContentRights.parse(rights);

  next["qc"] = qcFor(next, ctx);
  return next;
}

/* ── AI tag helpers ───────────────────────────────────────────────────────── */

/** Every field the tagging standard covers; an override on any of them is recorded as a staff tag. */
export const TAG_FIELDS = [
  "school", "schools", "sport", "sports", "athleteSport", "contentType", "contentTypes", "categories", "brands",
  "setting", "moods", "safety", "summary", "keywords", "schoolBlock", "hook", "keyMoments", "editNotes", "onScreenText", "audioType",
] as const;

const strList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : []);

/**
 * The row's safety flags from a stored verdict, under the rules in force.
 * A verdict made under rules version 1 judged music and speech from a still
 * image and flagged every logo, so only its `minors` answer is kept, and its
 * profanity answer when true (a caption can show that); the rest read as
 * not checked. `thirdPartyLogos` is never carried over.
 */
export function safetyFrom(ai: AiTagVerdict): Record<string, boolean | null> {
  const current = (ai.rulesVersion ?? 1) >= AI_RULES_VERSION;
  const heard = current && ai.evidence?.transcript === true;
  return {
    profanity: heard || ai.safety.profanity === true ? ai.safety.profanity : null,
    copyrightedMusic: current && ai.evidence?.audio === true ? ai.safety.copyrightedMusic : null,
    minors: ai.safety.minors,
    collegeMarks: current ? (ai.safety.collegeMarks ?? null) : null,
  };
}

const TAGGABLE: ReadonlySet<string> = new Set(TAGGABLE_SPORTS);

/** The campus channels' schools (display form), which every run knows without a profile. */
export const CAMPUS_SCHOOLS = [
  "Baylor", "Duke", "Mississippi State", "NC State", "North Carolina", "Notre Dame", "Syracuse", "Texas A&M", "Vanderbilt", "Wake Forest",
];

function uniq<T>(values: readonly (T | undefined | null)[]): T[] {
  const out: T[] = [];
  for (const v of values) if (v !== undefined && v !== null && !out.includes(v)) out.push(v);
  return out;
}

function uniqSuggestions(values: readonly AiSuggestion[]): AiSuggestion[] {
  const seen = new Set<string>();
  return values.filter((s) => {
    const key = `${s.field}:${s.value.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The stored verdict, or undefined when absent or malformed (a bad verdict never breaks the pass). */
export function storedVerdict(value: unknown): AiTagVerdict | undefined {
  if (!isRecord(value)) return undefined;
  const parsed = AiTagVerdict.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

const schoolCache = new WeakMap<ReadonlyMap<string, Item>, Map<string, string>>();

/** Lowercased school name → display form: the campus schools plus every profile's school. */
function knownSchools(ctx: Pick<EnrichContext, "profilesByHandle">): Map<string, string> {
  const cached = schoolCache.get(ctx.profilesByHandle);
  if (cached) return cached;
  const index = new Map<string, string>();
  for (const school of CAMPUS_SCHOOLS) index.set(school.toLowerCase(), school);
  for (const profile of ctx.profilesByHandle.values()) {
    const school = str(profile["school"])?.trim();
    if (school && !index.has(school.toLowerCase())) index.set(school.toLowerCase(), school);
  }
  schoolCache.set(ctx.profilesByHandle, index);
  return index;
}

function findProfile(ctx: EnrichContext, id: string): Item | undefined {
  for (const profile of ctx.profilesByHandle.values()) if (profile["id"] === id) return profile;
  return undefined;
}

/* ── QC ───────────────────────────────────────────────────────────────────── */

/** Per-surface verdicts. The app and site keep today's rule; partners use the syndication rule; reasons feed the queue. */
export function qcFor(row: Item, ctx: Pick<EnrichContext, "series" | "now">): ContentQc {
  const now = ctx.now ?? new Date();
  const reasons: string[] = [];
  const published = row["transcodeStatus"] === "published" && typeof row["publishedAt"] === "string";
  const hasFile = Boolean(resolveSyndicationFiles(row)) || typeof row["playbackPath"] === "string" || typeof row["playbackUrl"] === "string";
  // A card with no poster renders as a blank tile on every surface, so a
  // missing one is a hold, not a cosmetic note.
  const hasPoster = typeof row["thumbPath"] === "string" || typeof row["thumbUrl"] === "string";
  const app: ContentQc["app"] = published && hasFile && hasPoster ? "ready" : "needs-review";
  if (!published) reasons.push("not published");
  if (!hasFile) reasons.push("no playable file");
  if (!hasPoster) reasons.push("no poster");

  // A short clip with nothing usable in its caption is that way by nature:
  // it keeps its safety checks and leaves the tagging and title queues.
  const minor = isMinorClip(row);
  const titleWordCount = String(row["title"] ?? "").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  const site: ContentQc["site"] = app === "ready" && titleWordCount >= 2 ? "ready" : app === "ready" ? "needs-tagging" : app;
  if (titleWordCount < 2 && !minor) reasons.push("title under two words");
  // A title a rule made up (from a handle, the channel, one word of caption)
  // waits for a person until someone writes one; a staff title is an override.
  const overrides = Array.isArray(row["overrides"]) ? (row["overrides"] as string[]) : [];
  if (!minor && typeof row["titleSource"] === "string" && RULE_TITLE_SOURCES.has(row["titleSource"]) && !overrides.includes("title")) {
    reasons.push(TITLE_NEEDS_WRITING);
  }

  const tagging: string[] = [];
  if (!minor) {
    if (typeof row["incompleteProfile"] === "string") tagging.push("athlete profile incomplete");
    if (!row["sport"]) tagging.push("sport unknown");
    if (!row["contentType"]) tagging.push("content type unknown");
    if (Array.isArray(row["unresolvedHandles"]) && (row["unresolvedHandles"] as string[]).length > 0) tagging.push("unresolved handles");
    tagging.push(...reviewReasons(row));
  }
  // Music with no speech over it asks for a look. It does not hold the clip.
  if (isRecord(row["safety"]) && row["safety"]["copyrightedMusic"] === true) tagging.push(MUSIC_REVIEW);
  const base = baseEligibility(row, ctx.series, now);
  // Safety flags hold a clip for review, not for a rights decision.
  const rightsReasons = base.reasons.filter((r) => !r.startsWith(SAFETY_REASON) && /rights|music|marks|expired|available/.test(r));
  let partners: ContentQc["partners"] = "ready";
  if (!base.eligible) partners = rightsReasons.length > 0 ? "needs-rights" : "needs-review";
  if (partners === "ready" && tagging.length > 0) partners = "needs-tagging";
  reasons.push(...base.reasons.filter((r) => r !== "not published"), ...tagging);

  const youtube: ContentQc["youtube"] = row["assetType"] === "episode" ? (hasFile ? "ready" : "needs-review") : undefined;
  return ContentQc.parse({
    app,
    site,
    partners,
    ...(youtube ? { youtube } : {}),
    reasons: [...new Set(reasons)],
    at: now.toISOString(),
  });
}

/** The review reason for a clip whose audio is music with no speech over it. */
export const MUSIC_REVIEW = "music check";

/** A clip this short with a caption this thin is not worth a person's time to tag or title. */
export const MINOR_CLIP_MAX_SECONDS = 15;

/**
 * A short post with no description: under the length cap and fewer than two
 * real words in its caption. Some content is like this by nature, so it stays
 * out of the tagging and title queues. A clip with no known length is never
 * minor, and neither is an episode.
 */
export function isMinorClip(row: Item): boolean {
  const duration = row["duration"];
  if (typeof duration !== "number" || duration <= 0 || duration > MINOR_CLIP_MAX_SECONDS) return false;
  if (row["assetType"] === "episode") return false;
  const source = isRecord(row["source"]) ? row["source"] : {};
  const caption = str(source["caption"]) ?? "";
  return titleWords(titleCandidate(caption)).length < 2;
}

/** Below this, a primary tag from a rule or Claude waits for a person. */
export const LOW_CONFIDENCE = 0.6;

const PRIMARY_TAGS: Array<[string, string]> = [
  ["school", "school"],
  ["sport", "sport"],
  ["contentType", "content type"],
];

/**
 * The tagging standard's review rules. Safety flags are added by the
 * eligibility rule instead, since they also hold the clip off the partner
 * feed. Here: a primary tag under 0.6 on a row Claude has tagged, a content
 * type of "other", or a value Claude proposed that is not on a list.
 */
export function reviewReasons(row: Item): string[] {
  const reasons: string[] = [];
  const overrides = new Set(Array.isArray(row["overrides"]) ? (row["overrides"] as string[]) : []);
  // Rows the Claude pass has not reached keep today's queue, so the weak rule
  // hints they carry (an athlete's roster sport at 0.4) do not flood it.
  if (typeof row["aiTaggedAt"] === "string" && isRecord(row["tagSources"])) {
    const sources = row["tagSources"];
    for (const [field, label] of PRIMARY_TAGS) {
      const p = sources[field];
      if (!isRecord(p) || p["source"] === "staff" || overrides.has(field)) continue;
      if (typeof p["confidence"] === "number" && p["confidence"] < LOW_CONFIDENCE) reasons.push(`low confidence ${label}`);
    }
  }
  if (row["contentType"] === "other" && !overrides.has("contentType")) reasons.push("content type other");
  if (Array.isArray(row["aiSuggestions"]) && row["aiSuggestions"].length > 0) reasons.push("new value suggested");
  // The hourly YouTube pass found a possible copy it could not link alone.
  if (row["youtubeCandidate"] && !row["youtubeId"]) reasons.push(YOUTUBE_MATCH_UNSURE);
  return reasons;
}
