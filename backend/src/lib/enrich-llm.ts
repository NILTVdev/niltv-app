/**
 * Claude tagging pass (content foundation). One call per small batch of
 * clips returns every tag in the content tagging standard: schools, sports,
 * content type, Timeless Categories, brands, setting, moods, a one-sentence
 * summary, keywords, safety flags, college marks, the hook, key moments,
 * edit notes and a confidence per tag.
 *
 * Claude sees each clip's caption, its handles, the poster's school and sport
 * and the channel, plus whatever the analysis step produced: frames with
 * their timestamps, a transcript and the audio type. A clip the analysis
 * step has not reached arrives with its poster only, and the tags that need
 * sound or time (profanity, music, hook, moments, edit notes) come back
 * null. Structured output is built from the same
 * vocabularies the contract exports, so nothing outside a list can come back
 * as a tag; a value that is not on a list arrives as a suggestion, which is
 * stored for staff and never applied.
 *
 * The vocabulary definitions are the system prompt and the cached prefix.
 * The SDK's structured-output helper speaks Zod v4, so the response schema is
 * built with `zod/v4`; `AiTagVerdict` in @niltv/types is the stored shape and
 * a test keeps the two in step.
 *
 * Merging (who wins over whom) is not decided here: see `mergeAiTags` in
 * enrich.ts. Runs at ingest (ai-tagging.ts) and in the backfill.
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import {
  AI_RULES_VERSION,
  type AiTagEvidence,
  type AiTagVerdict,
  ContentAudioType,
  ContentHook,
  ContentMood,
  ContentSetting,
  ContentType,
  TAGGABLE_SPORTS,
  TimelessCategory,
} from "@niltv/types";
import * as z from "zod/v4";
import { CAMPUS_SCHOOLS } from "./enrich";

/** The one model id the tagging pass uses. */
export const MODEL = "claude-sonnet-5-5";

const TagSportV4 = z.enum(TAGGABLE_SPORTS as [string, ...string[]]);
const ContentTypeV4 = z.enum(ContentType.options);
const Confidence = z.number().min(0).max(1);

const VerdictV4 = z.object({
  id: z.string(),
  primarySchool: z.string().nullable(),
  otherSchools: z.array(z.string()),
  primarySport: TagSportV4.nullable(),
  otherSports: z.array(TagSportV4),
  contentType: ContentTypeV4,
  otherContentTypes: z.array(ContentTypeV4),
  categories: z.array(z.enum(TimelessCategory.options)),
  brands: z.array(z.object({ name: z.string(), sponsored: z.boolean() })),
  setting: z.enum(ContentSetting.options),
  moods: z.array(z.enum(ContentMood.options)),
  summary: z.string(),
  keywords: z.array(z.string()),
  safety: z.object({
    profanity: z.boolean().nullable(),
    copyrightedMusic: z.boolean().nullable(),
    minors: z.boolean(),
    collegeMarks: z.boolean(),
  }),
  collegeMarkSchools: z.array(z.string()),
  hook: z.object({ type: z.enum(ContentHook.shape.type.options), text: z.string(), atSec: z.number() }).nullable(),
  keyMoments: z.array(z.object({ startSec: z.number(), endSec: z.number(), why: z.string() })),
  editNotes: z
    .object({
      startAtSec: z.number().nullable(),
      trims: z.array(z.object({ startSec: z.number(), endSec: z.number(), why: z.string() })),
      hasCaptions: z.boolean().nullable(),
      thumbnailAtSec: z.number().nullable(),
      notes: z.string(),
    })
    .nullable(),
  onScreenText: z.array(z.string()),
  confidence: z.object({
    school: Confidence,
    sport: Confidence,
    contentType: Confidence,
    categories: Confidence,
    brands: Confidence,
    setting: Confidence,
    moods: Confidence,
    safety: Confidence,
  }),
  suggestions: z.array(z.object({ field: z.enum(["school", "sport", "contentType", "category", "setting"]), value: z.string() })),
});
const BatchV4 = z.object({ items: z.array(VerdictV4) });
export type RawVerdict = z.infer<typeof VerdictV4>;

export interface TagImage {
  mediaType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  /** base64, no line breaks */
  data: string;
}

/** A frame from the clip and where in the clip it was taken. */
export interface TagFrame extends TagImage {
  atSec: number;
}

/** One clip as Claude sees it. */
export interface TagInput {
  id: string;
  caption: string;
  /** our account that posted or carries it */
  channel?: string;
  /** the original poster's handle when it is a person (collab posts) */
  authorHandle?: string;
  /** handles tagged in the caption */
  mentions?: string[];
  /** the poster's school (campus channel or credited athlete), a known fact */
  posterSchool?: string;
  /** the credited athlete's own sport, a hint only */
  athleteSport?: string;
  poster?: TagImage;
  /** frames from the analysis step, in time order */
  frames?: TagFrame[];
  /** timestamped transcript from the analysis step ("[0.0] text" lines); empty string means no speech */
  transcript?: string;
  /** what the audio track holds, measured by the analysis step */
  audioType?: ContentAudioType;
  /** clip length in seconds */
  durationSec?: number;
}

/** What a clip's input lets the pass judge: stamped on the verdict as `evidence`. */
export function evidenceFor(input: TagInput): AiTagEvidence {
  return {
    frames: (input.frames?.length ?? 0) + (input.poster ? 1 : 0),
    transcript: typeof input.transcript === "string",
    audio: input.audioType !== undefined,
  };
}

export const SYSTEM = `You tag short-form college sports videos for NIL TV. For each clip you get the Instagram caption, the handles, who posted it with their school and sport, the channel, and what was extracted from the video: usually a poster frame, and when the clip has been analysed, more frames with their timestamps, a timestamped transcript and the audio type. Answer only in the vocabularies below, one item per clip id. Judge only from what you were given.

Schools
- primarySchool: leave null when the poster's school is given (it is a known fact and wins). Otherwise name the school the clip is about, or null.
- otherSchools: every other school the caption names or a frame shows (a jersey, a logo, an arena). Use these exact names when they apply: ${CAMPUS_SCHOOLS.join(", ")}. Otherwise use the school's common short name.

College marks
- collegeMarkSchools: every college whose logo, wordmark or mascot is visible in any frame, the poster's own school included. Same naming as otherSchools. A school that is only named in the caption is not a mark.
- safety.collegeMarks: true when collegeMarkSchools is not empty.
- Only colleges count. Apparel brands (Nike, Adidas, Under Armour), conferences (ACC, SEC), the NCAA, TV networks, pro teams and sponsors are not college marks and never set this flag.

Sports (values: ${TAGGABLE_SPORTS.join(", ")})
- primarySport: only when the clip is focused on that sport: a game, practice, drill or highlight. A vlog, skit, meal or interview with no play on screen has null.
- otherSports: every other sport that appears, inclusively. A swimmer taking a half-court shot is swim-dive and basketball.
- The athlete's own sport is a hint, never proof that the clip shows it.

Content type: one primary that best describes what the video IS, plus every other type that fits. Use "other" only when nothing fits.
- hype-announcement: welcomes, signings, commitments, teasers, launches
- training-workout: practice, lifting, drills, conditioning, grind
- skit-humor: comedy, POV, relatable bits
- singing-audition: singing, covers, NIL Star auditions
- interview-podcast: sit-down conversations, podcast clips
- ditl-vlog: day in the life, vlog, routine
- celebration-highlight: wins, plays, records, celebrations
- team-qa: questions to teammates, question of the day
- brand-sponsored: paid partnerships, product promotion, promo codes
- what-i-eat: meals, nutrition, cooking
- travel-road: travel days, away games, bus and flight content
- gear-haul: gear, unboxing, shoutouts to brands for product
- game-day: game day itself, pregame, on-field or courtside
- media-day: media day, photo shoots
- grwm-fitcheck: getting ready, outfits
- recovery: recovery, rehab, ice baths, mobility
- micd-up: mic'd up during play or practice
- bts: behind the scenes of a shoot
- other: none of the above

Timeless Categories (zero or more): ${TimelessCategory.options.join(", ")}.
- Training, workouts, recovery, skill tutorials and mindset posts get no category.
- Game moments and team hype are Community.
- Competitions are formats (trivia, challenges, sport swaps), not real games.
- Music is auditions and performances, not finalist intros.
- A brand deal is a brand, not a category.

Brands: every brand named or clearly shown. sponsored is true only for a paid placement (paid partnership label, #ad, promo code, "thanks to X for"), not for a logo that happens to be on screen. A brand never affects safety.
Setting (one): ${ContentSetting.options.join(", ")}.
Moods (one or two): ${ContentMood.options.join(", ")}.
Summary: one plain sentence saying what happens, no hashtags or emoji.
Keywords: up to ten short topic words, lowercase.
On-screen text: the text burned into the frames (creator captions, titles, scoreboards), one entry per distinct line, in order. Empty when there is none.

Safety. Set a flag to true only when you can see or read the evidence; do not guess.
- profanity: profanity in the transcript, the on-screen text or the caption. With no transcript given, answer null unless the caption or on-screen text itself contains profanity.
- copyrightedMusic: the audio type is "music" (music with no speech over it). With no audio type given, answer null. Never infer music from a picture or a caption.
- minors: someone who looks under 18 is on screen. This is the one flag where you say true when unsure.

Timing tags need frames with timestamps or a transcript. With only a poster, answer hook null, keyMoments empty and editNotes null.
- hook: how the clip opens in its first three seconds. type is one of ${ContentHook.shape.type.options.join(", ")}; text is the opening words or a short description of the opening picture; atSec is where it lands. "slow-start" means nothing draws the viewer in early; "none" means there is no discernible opening beat.
- keyMoments: up to three stretches worth cutting to (the payoff, a quote, a reaction), with start and end in seconds and a few words on why.
- editNotes: suggestions for a tighter cut. startAtSec is where a better opening would start (null when the opening already works). trims are stretches to remove (dead air, a slow lead-in). hasCaptions says whether captions are already burned in (null when you cannot tell). thumbnailAtSec is the timestamp of the best poster frame among the frames you were given. notes is one or two plain sentences. Never suggest a time beyond the clip's length.

Confidence: your own certainty, 0 to 1, per tag group. Be honest: under 0.6 sends the clip to a person.
Suggestions: when the right sport, content type, Timeless Category, setting or school is not on a list, put it in suggestions instead of forcing a wrong value.`;

let client: Anthropic | undefined;

/** The shared client. A key passed in (from SSM) wins over ANTHROPIC_API_KEY. */
export function anthropicClient(apiKey?: string): Anthropic {
  if (apiKey) return (client = new Anthropic({ apiKey }));
  return (client ??= new Anthropic());
}

/** The slice of the SDK the pass uses, so tests can hand in a fake. */
export interface TagClient {
  messages: { parse: Anthropic["messages"]["parse"] };
}

/** Longest transcript sent for one clip, in characters; a longer one is cut at a line break and marked. */
export const MAX_TRANSCRIPT_CHARS = 6000;

const clipTranscript = (transcript: string): string => {
  const text = transcript.trim();
  if (text.length === 0) return "transcript: (no speech)";
  if (text.length <= MAX_TRANSCRIPT_CHARS) return `transcript:\n${text}`;
  const cut = text.slice(0, MAX_TRANSCRIPT_CHARS);
  const at = cut.lastIndexOf("\n");
  return `transcript (first part only, the rest was cut):\n${at > 0 ? cut.slice(0, at) : cut}`;
};

const clipText = (c: TagInput): string => {
  const frames = c.frames ?? [];
  const facts = [
    c.channel ? `channel=@${c.channel}` : "",
    c.authorHandle ? `posted by=@${c.authorHandle}` : "",
    c.posterSchool ? `poster's school=${c.posterSchool}` : "",
    c.athleteSport ? `athlete's own sport=${c.athleteSport}` : "",
    c.mentions && c.mentions.length > 0 ? `tagged=${c.mentions.map((h) => `@${h}`).join(" ")}` : "",
    c.durationSec !== undefined ? `length=${c.durationSec}s` : "",
    c.audioType ? `audio type=${c.audioType}` : "no audio type",
    c.poster ? "poster frame attached above" : "no poster frame",
    frames.length > 0 ? `${frames.length} frames attached above at ${frames.map((f) => `${f.atSec}s`).join(", ")}` : "no timed frames",
  ].filter(Boolean);
  const transcript = typeof c.transcript === "string" ? `\n${clipTranscript(c.transcript)}` : "\nno transcript";
  return `id: ${c.id}\n${facts.join("; ")}\ncaption: ${c.caption.replace(/\s+/g, " ").slice(0, 1200)}${transcript}`;
};

const imageBlock = (image: TagImage): Anthropic.ContentBlockParam => ({
  type: "image",
  source: { type: "base64", media_type: image.mediaType, data: image.data },
});

/** The user message: each clip's poster and timed frames (when there are any) then its text. */
export function buildContent(inputs: readonly TagInput[]): Anthropic.ContentBlockParam[] {
  const blocks: Anthropic.ContentBlockParam[] = [];
  for (const c of inputs) {
    if (c.poster) blocks.push(imageBlock(c.poster));
    for (const frame of c.frames ?? []) {
      blocks.push({ type: "text", text: `frame at ${frame.atSec}s:` });
      blocks.push(imageBlock(frame));
    }
    blocks.push({ type: "text", text: clipText(c) });
  }
  blocks.push({ type: "text", text: `Tag each of the ${inputs.length} clips above. Return one item per id.` });
  return blocks;
}

const span = <T extends { startSec: number; endSec: number; why: string }>(m: T, max: number | undefined): T | undefined => {
  const startSec = Math.max(0, m.startSec);
  const endSec = max === undefined ? m.endSec : Math.min(m.endSec, max);
  return endSec > startSec && m.why.trim().length > 0 ? { ...m, startSec, endSec, why: m.why.trim() } : undefined;
};

const within = (sec: number | null, max: number | undefined): number | null =>
  sec === null || sec < 0 || (max !== undefined && sec > max) ? null : sec;

/**
 * A model verdict → the stored shape: trimmed, capped, deduplicated, stamped
 * with the rules version and what the pass was shown. Tags the input could
 * not support are emptied here whatever the model said: no transcript means
 * no profanity verdict from speech, no audio type means no music verdict,
 * and no timed frames or transcript means no hook, moments or edit notes.
 */
export function toStoredVerdict(raw: RawVerdict, input?: TagInput): AiTagVerdict {
  const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];
  const { id: _id, ...rest } = raw;
  const evidence = input ? evidenceFor(input) : undefined;
  const timed = !evidence || evidence.transcript || (input?.frames?.length ?? 0) > 0;
  const max = input?.durationSec;
  const marks = uniq(raw.collegeMarkSchools.map((s) => s.trim()).filter(Boolean));
  const hook = timed && raw.hook && raw.hook.text.trim().length > 0 ? { ...raw.hook, text: raw.hook.text.trim(), atSec: within(raw.hook.atSec, max) ?? 0 } : null;
  const editNotes =
    timed && raw.editNotes
      ? {
          startAtSec: within(raw.editNotes.startAtSec, max),
          trims: raw.editNotes.trims.map((t) => span(t, max)).filter((t) => t !== undefined),
          hasCaptions: raw.editNotes.hasCaptions,
          thumbnailAtSec: within(raw.editNotes.thumbnailAtSec, max),
          notes: raw.editNotes.notes.trim(),
        }
      : null;
  return {
    ...rest,
    safety: {
      // A caption or on-screen text can still show profanity without a transcript, so a true stands.
      profanity: evidence && !evidence.transcript && raw.safety.profanity !== true ? null : raw.safety.profanity,
      copyrightedMusic: evidence && !evidence.audio ? null : raw.safety.copyrightedMusic,
      minors: raw.safety.minors,
      collegeMarks: marks.length > 0,
    },
    collegeMarkSchools: marks,
    hook,
    keyMoments: timed ? raw.keyMoments.map((m) => span(m, max)).filter((m) => m !== undefined).slice(0, 3) : [],
    editNotes,
    onScreenText: uniq(raw.onScreenText.map((t) => t.trim()).filter(Boolean)).slice(0, 20),
    ...(input?.audioType ? { audioType: input.audioType } : {}),
    rulesVersion: AI_RULES_VERSION,
    ...(evidence ? { evidence } : {}),
    primarySchool: raw.primarySchool?.trim() || null,
    otherSchools: uniq(raw.otherSchools.map((s) => s.trim()).filter(Boolean)),
    otherSports: uniq(raw.otherSports.filter((s) => s !== raw.primarySport)),
    otherContentTypes: uniq(raw.otherContentTypes.filter((t) => t !== raw.contentType)),
    categories: uniq(raw.categories),
    brands: raw.brands.map((b) => ({ name: b.name.trim(), sponsored: b.sponsored })).filter((b) => b.name.length > 0),
    moods: uniq(raw.moods).slice(0, 2),
    summary: raw.summary.trim(),
    keywords: uniq(raw.keywords.map((k) => k.trim().toLowerCase()).filter(Boolean)).slice(0, 10),
    suggestions: raw.suggestions.map((s) => ({ field: s.field, value: s.value.trim() })).filter((s) => s.value.length > 0),
  } as AiTagVerdict;
}

export interface TagBatchResult {
  verdicts: Map<string, AiTagVerdict>;
  /** the model declined the batch; these ids are recorded as tried so they are not paid for every hour */
  refused: boolean;
  usage?: { input: number; output: number; cacheRead: number };
}

/**
 * Tag a small batch (about four clips with posters) in one call. Ids the
 * model dropped are simply absent. Throws on API errors, so the caller can
 * leave those clips for the next run.
 */
export async function tagWithClaude(inputs: readonly TagInput[], api: TagClient = anthropicClient()): Promise<TagBatchResult> {
  const verdicts = new Map<string, AiTagVerdict>();
  if (inputs.length === 0) return { verdicts, refused: false };
  const response = await api.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
    output_config: { effort: "low", format: zodOutputFormat(BatchV4) },
    messages: [{ role: "user", content: buildContent(inputs) }],
  });
  const usage = {
    input: response.usage.input_tokens,
    output: response.usage.output_tokens,
    cacheRead: response.usage.cache_read_input_tokens ?? 0,
  };
  if (response.stop_reason === "refusal") return { verdicts, refused: true, usage };
  if (!response.parsed_output) return { verdicts, refused: false, usage };
  const wanted = new Map(inputs.map((c) => [c.id, c]));
  for (const item of response.parsed_output.items) {
    const input = wanted.get(item.id);
    if (input) verdicts.set(item.id, toStoredVerdict(item, input));
  }
  return { verdicts, refused: false, usage };
}

/** Rough token cost of one clip, for the backfill's estimate: text, poster and the reply. */
export const ESTIMATED_TOKENS_PER_CLIP = { input: 1600, output: 900 } as const;
