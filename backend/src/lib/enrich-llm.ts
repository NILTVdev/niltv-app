/**
 * Claude tagging pass (content foundation). One call per small batch of
 * clips returns every tag in the content tagging standard: schools, sports,
 * content type, Timeless Categories, brands, setting, moods, a one-sentence
 * summary, keywords, partner safety flags and a confidence per tag.
 *
 * Claude sees each clip's caption, its handles, the poster's school and sport,
 * the channel and the poster image. Structured output is built from the same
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
import { ContentMood, ContentSetting, ContentType, type AiTagVerdict, TAGGABLE_SPORTS, TimelessCategory } from "@niltv/types";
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
  safety: z.object({ profanity: z.boolean(), thirdPartyLogos: z.boolean(), copyrightedMusic: z.boolean(), minors: z.boolean() }),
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
}

export const SYSTEM = `You tag short-form college sports videos for NIL TV. For each clip you get the Instagram caption, the handles, who posted it with their school and sport, the channel, and usually the poster frame. Answer only in the vocabularies below, one item per clip id.

Schools
- primarySchool: leave null when the poster's school is given (it is a known fact and wins). Otherwise name the school the clip is about, or null.
- otherSchools: every other school the caption names or the frame shows (a jersey, a logo, an arena). Use these exact names when they apply: ${CAMPUS_SCHOOLS.join(", ")}. Otherwise use the school's common short name.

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

Brands: every brand named or clearly shown. sponsored is true only for a paid placement (paid partnership label, #ad, promo code, "thanks to X for"), not for a logo that happens to be on screen.
Setting (one): ${ContentSetting.options.join(", ")}.
Moods (one or two): ${ContentMood.options.join(", ")}.
Summary: one plain sentence saying what happens, no hashtags or emoji.
Keywords: up to ten short topic words, lowercase.
Safety (partner feeds): profanity (spoken or written), thirdPartyLogos (a brand or school logo other than NIL TV's is prominent), copyrightedMusic (a recognisable commercial song), minors (anyone who looks under 18 on screen). When unsure, say true.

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

const clipText = (c: TagInput): string => {
  const facts = [
    c.channel ? `channel=@${c.channel}` : "",
    c.authorHandle ? `posted by=@${c.authorHandle}` : "",
    c.posterSchool ? `poster's school=${c.posterSchool}` : "",
    c.athleteSport ? `athlete's own sport=${c.athleteSport}` : "",
    c.mentions && c.mentions.length > 0 ? `tagged=${c.mentions.map((h) => `@${h}`).join(" ")}` : "",
    c.poster ? "poster frame attached above" : "no poster frame",
  ].filter(Boolean);
  return `id: ${c.id}\n${facts.join("; ")}\ncaption: ${c.caption.replace(/\s+/g, " ").slice(0, 1200)}`;
};

/** The user message: each clip's poster (when there is one) then its text. */
export function buildContent(inputs: readonly TagInput[]): Anthropic.ContentBlockParam[] {
  const blocks: Anthropic.ContentBlockParam[] = [];
  for (const c of inputs) {
    if (c.poster) blocks.push({ type: "image", source: { type: "base64", media_type: c.poster.mediaType, data: c.poster.data } });
    blocks.push({ type: "text", text: clipText(c) });
  }
  blocks.push({ type: "text", text: `Tag each of the ${inputs.length} clips above. Return one item per id.` });
  return blocks;
}

/** A model verdict → the stored shape: trimmed, capped, deduplicated. */
export function toStoredVerdict(raw: RawVerdict): AiTagVerdict {
  const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];
  const { id: _id, ...rest } = raw;
  return {
    ...rest,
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
  const wanted = new Set(inputs.map((c) => c.id));
  for (const item of response.parsed_output.items) if (wanted.has(item.id)) verdicts.set(item.id, toStoredVerdict(item));
  return { verdicts, refused: false, usage };
}

/** Rough token cost of one clip, for the backfill's estimate: text, poster and the reply. */
export const ESTIMATED_TOKENS_PER_CLIP = { input: 1600, output: 600 } as const;
