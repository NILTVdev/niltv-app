/**
 * NIL TV Portal contract (portal.niltv.com): the signed-in workspace for
 * athletes, guests and staff. Every request and response shape the portal
 * API speaks lives here, and so does the permission table, so the server
 * check and the client menu read the same rules.
 *
 * Conversations use the CONV# model from the app messaging plan, so the
 * mobile app can read the same threads later.
 */
import { z } from "zod";
import { IsoDate } from "./primitives";

/* ── Roles, desks, reference lists ─────────────────────────────────────────── */

export const PortalRole = z.enum(["athlete", "guest", "staff", "admin"]);
export type PortalRole = z.infer<typeof PortalRole>;

/**
 * active   = can sign in to the portal
 * ready    = an accepted athlete synced from onboarding, waiting to be enabled
 * disabled = access removed (row kept so history keeps its name)
 */
export const PortalMemberStatus = z.enum(["active", "ready", "disabled"]);
export type PortalMemberStatus = z.infer<typeof PortalMemberStatus>;

/** Shared staff inboxes athletes and guests write to. */
export const Desk = z.enum(["content", "support", "payments"]);
export type Desk = z.infer<typeof Desk>;

export const DESK_LABELS: Record<Desk, string> = {
  content: "Content team",
  support: "Athlete support",
  payments: "Payments",
};

/** Campus channels, as listed on the athlete signup form. Key = channel slug. */
export const CAMPUS_CHANNELS: Record<string, { name: string; school: string }> = {
  truebluetv: { name: "TrueBlue TV", school: "Duke" },
  chapelhilltv: { name: "Chapel Hill TV", school: "North Carolina" },
  redpacktv: { name: "Red Pack TV", school: "NC State" },
  dorecitytv: { name: "Dore City TV", school: "Vanderbilt" },
  starkvilletv: { name: "Starkville TV", school: "Mississippi State" },
  collegestationtv: { name: "College Station TV", school: "Texas A&M" },
  brazostv: { name: "Brazos TV", school: "Baylor" },
  goldendometv: { name: "Golden Dome TV", school: "Notre Dame" },
  goldsalemtv: { name: "Gold Salem TV", school: "Wake Forest" },
  saltcitytv: { name: "Salt City TV", school: "Syracuse" },
};

/** Sports exactly as the athlete signup form lists them. Each one gets its own chat. */
export const PORTAL_SPORTS = [
  "Men's Cross Country", "Women's Cross Country", "Field Hockey", "Football", "Women's Soccer",
  "Men's Soccer", "Women's Volleyball", "Water Polo", "Men's Swim and Dive", "Women's Swim and Dive",
  "Men's Basketball", "Women's Basketball", "Bowling", "Fencing", "Men's Gymnastics",
  "Women's Gymnastics", "Men's Ice Hockey", "Women's Ice Hockey", "Rifle", "Skiing",
  "Men's Track and Field", "Women's Track and Field", "Men's Wrestling", "Women's Wrestling", "Baseball",
  "Beach Volleyball", "Men's Golf", "Women's Golf", "Men's Lacrosse", "Women's Lacrosse", "Rowing",
  "Softball", "Men's Tennis", "Women's Tennis", "Men's Volleyball", "Women's Water Polo", "Triathlon",
  "Cheer", "Dance", "Other",
] as const;

/* ── Permissions (one table for the server check and the client menu) ─────── */

export const PORTAL_PERMISSIONS = {
  /** post in Announcements, hide any message */
  moderate: ["staff", "admin"],
  /** read and answer the content and support desks */
  answerDesks: ["staff", "admin"],
  /** read and answer the payments desk */
  answerPayments: ["admin"],
  /** create and edit group chats */
  manageGroups: ["admin"],
  /** create, edit, lock and cancel schedule events */
  manageEvents: ["staff", "admin"],
  /** availability across the roster */
  viewAvailability: ["staff", "admin"],
  /** create and edit postings, see and decide on interest */
  managePostings: ["staff", "admin"],
  /** see postings and mark interest */
  viewPostings: ["athlete", "staff", "admin"],
  /** post asks, decide on claims, review submissions */
  manageHub: ["staff", "admin"],
  /** see the Content Hub */
  viewHub: ["athlete", "staff", "admin"],
  /** athlete list with contact details, onboarding state and Stripe status */
  viewRoster: ["staff", "admin"],
  /** add and remove guests */
  manageGuests: ["staff", "admin"],
  /** change roles, enable athletes, add staff, edit settings */
  manageAccess: ["admin"],
  /** request a change to your own athlete page */
  requestPageChange: ["athlete"],
  /** work the page change request queue */
  manageRequests: ["staff", "admin"],
  /** the Payouts screen */
  viewPayouts: ["admin"],
  /** the athlete Payments, My posts and Refer screens */
  athleteTools: ["athlete"],
} as const satisfies Record<string, readonly PortalRole[]>;

export type PortalPermission = keyof typeof PORTAL_PERMISSIONS;

export function portalCan(role: PortalRole | undefined, permission: PortalPermission): boolean {
  if (!role) return false;
  return (PORTAL_PERMISSIONS[permission] as readonly PortalRole[]).includes(role);
}

/** Desks a role may write to (athletes and guests) or answer (staff and admins). */
export function desksFor(role: PortalRole): Desk[] {
  switch (role) {
    case "athlete":
      return ["content", "support", "payments"];
    case "guest":
      return ["content", "support"];
    case "staff":
      return ["content", "support"];
    case "admin":
      return ["content", "support", "payments"];
  }
}

export const isStaffRole = (role: PortalRole | undefined): boolean => role === "staff" || role === "admin";

/**
 * Sent with portal API requests while someone is at the tab (focused, recent
 * input). Only those requests count as "seen", which cancels summaries and
 * holds back pushes; background polls from an unattended tab do not.
 */
export const PORTAL_ATTENDED_HEADER = "x-portal-attended";

/* ── Members ───────────────────────────────────────────────────────────────── */

/*
 * Notifications follow one ladder, quietest first:
 *
 *   1. the badge in the portal, for everything
 *   2. a phone or browser notification (web push), for what is addressed to you
 *   3. one summary email, only for what is still unseen an hour later,
 *      at most daily while you stay away, never 10 PM to 8 AM your time
 *
 * Each topic picks how far up the ladder it goes.
 */

/**
 * now    push right away, and in the summary email if still unseen
 * daily  the summary email only
 * off    the portal badge only
 */
export const NotifyCadence = z.enum(["now", "daily", "off"]);
export type NotifyCadence = z.infer<typeof NotifyCadence>;

export const NotifyTopic = z.enum(["direct", "groups", "announcements", "channels", "schedule", "postings"]);
export type NotifyTopic = z.infer<typeof NotifyTopic>;

/** Channels never push: the busiest threads stay a count in the summary at most. */
export const NOTIFY_TOPIC_CADENCES: Record<NotifyTopic, readonly NotifyCadence[]> = {
  direct: ["now", "daily", "off"],
  groups: ["now", "daily", "off"],
  announcements: ["now", "daily", "off"],
  channels: ["daily", "off"],
  schedule: ["now", "daily", "off"],
  postings: ["now", "daily", "off"],
};

const NotifyPrefsShape = z.object({
  /** desk replies, @mentions of you, posting and claim decisions */
  direct: NotifyCadence.default("now"),
  groups: NotifyCadence.default("now"),
  announcements: NotifyCadence.default("now"),
  /** Every athlete, campus and sport chats */
  channels: NotifyCadence.default("off"),
  /** time polls, set times, changes and cancellations */
  schedule: NotifyCadence.default("now"),
  /** new internal postings and content asks */
  postings: NotifyCadence.default("daily"),
  /** push notifications show the first line of the message. Off until the member turns it on: lock screens show pushes. */
  previews: z.boolean().default(false),
  /**
   * Activity email (summaries, important announcements, urgent schedule
   * changes). Off stops every one of them and leaves push alone. The
   * unsubscribe link in those emails turns this off without a sign-in.
   */
  emails: z.boolean().default(true),
});

/** Rows saved before cadences held one on/off flag per kind of email. */
const LEGACY_NOTIFY_KEYS: Record<string, { topic: NotifyTopic; on: NotifyCadence }> = {
  directMessages: { topic: "direct", on: "now" },
  groupMessages: { topic: "groups", on: "now" },
  channelMessages: { topic: "channels", on: "daily" },
  announcements: { topic: "announcements", on: "now" },
  schedule: { topic: "schedule", on: "now" },
  postings: { topic: "postings", on: "daily" },
};

export function upgradeNotifyPrefs(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const row = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, legacy] of Object.entries(LEGACY_NOTIFY_KEYS)) {
    if (typeof row[key] === "boolean") out[legacy.topic] = row[key] ? legacy.on : "off";
  }
  // Values already in the new shape win over a leftover flag.
  for (const [key, v] of Object.entries(row)) {
    if (!(key in LEGACY_NOTIFY_KEYS) || typeof v !== "boolean") out[key] = v;
  }
  return out;
}

export const NotifyPrefs = z.preprocess(upgradeNotifyPrefs, NotifyPrefsShape);

/**
 * POST /v1/unsubscribe?u={sub}&t={token}: no sign-in. The token is an HMAC of
 * the sub, so only the emailed link works. Mail clients' one-click POST sends
 * a form body (RFC 8058), which the route ignores; the query carries both.
 */
export const UnsubscribeResponse = z.object({ ok: z.literal(true) });
export type UnsubscribeResponse = z.infer<typeof UnsubscribeResponse>;
export type NotifyPrefs = z.infer<typeof NotifyPrefsShape>;

/** PATCH /v1/me: change some topics, keep the rest. */
export const NotifyPrefsUpdate = NotifyPrefsShape.partial();
export type NotifyPrefsUpdate = z.infer<typeof NotifyPrefsUpdate>;

export const StripeState = z.enum(["none", "pending", "complete", "international"]);
export type StripeState = z.infer<typeof StripeState>;

/**
 * Where an application stands in dashboard onboarding. The dashboard owns
 * every step up to accepted (staff review, agreement, Stripe). The roster
 * sync lets accepted athletes in; an admin can invite one earlier.
 */
export const ApplicantStage = z.enum(["applied", "approved", "agreement_sent", "signed", "stripe_pending", "accepted"]);
export type ApplicantStage = z.infer<typeof ApplicantStage>;

/**
 * Stages an admin may invite from before onboarding is finished: approved
 * by staff, with the agreement or Stripe still to do. `applied` (not yet
 * reviewed) never qualifies; `accepted` uses the normal invite.
 */
export const EARLY_INVITE_STAGES: readonly ApplicantStage[] = ["approved", "agreement_sent", "signed", "stripe_pending"];

/** Stripe state as onboarding implies it. International athletes skip Stripe. */
export function stripeForStage(stage: ApplicantStage, international: boolean): StripeState {
  if (international) return "international";
  if (stage === "accepted") return "complete";
  return stage === "stripe_pending" ? "pending" : "none";
}

/** A portal account (USER#{sub} / PORTAL). Staff see every field; nobody else sees another member's row. */
export const PortalMember = z.object({
  sub: z.string().min(1),
  email: z.string(),
  name: z.string(),
  role: PortalRole,
  status: PortalMemberStatus,
  /** staff and admins: the desks whose new messages email them */
  desks: z.array(Desk).default([]),
  /** athletes: campus channel slug from the signup form (CAMPUS_CHANNELS key) */
  campus: z.string().optional(),
  school: z.string().optional(),
  /** athletes: sport exactly as picked on the signup form */
  sport: z.string().optional(),
  year: z.string().optional(),
  instagram: z.string().optional(),
  /** the athlete's ath-* profile on niltv.com, when the roster has one */
  profileId: z.string().optional(),
  /** dashboard applications.id this athlete came from */
  applicationId: z.number().int().optional(),
  stripe: StripeState.optional(),
  /**
   * athletes invited early: where their dashboard onboarding stands, kept
   * current by the roster sync, and Home asks them to finish the agreement
   * or Stripe. Absent once onboarding is accepted.
   */
  onboarding: ApplicantStage.optional(),
  /** guests: who they are to us ("Gaming partner", "Photographer") */
  note: z.string().optional(),
  /** fields staff set by hand; the onboarding sync leaves these alone */
  edited: z.array(z.string()).default([]),
  timezone: z.string().optional(),
  notify: NotifyPrefs.default({}),
  createdAt: IsoDate,
  updatedAt: IsoDate.optional(),
  lastSeenAt: IsoDate.optional(),
});
export type PortalMember = z.infer<typeof PortalMember>;

/** The public face of a member inside the portal: no contact details. */
export const PortalPerson = z.object({
  sub: z.string(),
  name: z.string(),
  role: PortalRole,
  campus: z.string().optional(),
  sport: z.string().optional(),
});
export type PortalPerson = z.infer<typeof PortalPerson>;

/** What reaches members outside the portal right now (admin switches in Settings). */
export const PortalNotifications = z.object({
  activityEmails: z.boolean(),
  webPush: z.boolean(),
  /** VAPID application server key for PushManager.subscribe: only when push is on and set up */
  vapidPublicKey: z.string().optional(),
});
export type PortalNotifications = z.infer<typeof PortalNotifications>;

export const PortalMeResponse = z.object({
  member: PortalMember,
  unreadMessages: z.number().int().nonnegative(),
  notifications: PortalNotifications.default({ activityEmails: false, webPush: false }),
});
export type PortalMeResponse = z.infer<typeof PortalMeResponse>;

/* ── Display names ─────────────────────────────────────────────────────────── */

/**
 * Names staff posts are signed with, so nobody else may take them. Compared
 * after NFKC, lower case, and with spaces and punctuation removed, so
 * "N.I.L. TV  team" counts as "NIL TV Team".
 */
export const RESERVED_NAMES: readonly string[] = ["NIL TV", "NIL TV Team", ...Object.values(DESK_LABELS), "Staff", "Admin"];

/**
 * Cyrillic, Greek and Latin letters that look like the Latin letters in the
 * reserved names. NFKC leaves these alone, so they are mapped by hand.
 */
const LOOKALIKES: Readonly<Record<string, string>> = {
  "\u0410": "A", "\u0412": "B", "\u0415": "E", "\u041a": "K", "\u041c": "M", "\u041d": "H", "\u041e": "O",
  "\u0420": "P", "\u0421": "C", "\u0422": "T", "\u0423": "Y", "\u0425": "X", "\u0406": "I", "\u0408": "J",
  "\u0405": "S", "\u04c0": "I", "\u0430": "a", "\u0435": "e", "\u043e": "o", "\u0440": "p", "\u0441": "c",
  "\u0443": "y", "\u0445": "x", "\u0456": "i", "\u0458": "j", "\u0455": "s", "\u0501": "d", "\u04cf": "l",
  "\u04bb": "h", "\u051b": "q", "\u051d": "w", "\u0442": "t", "\u0391": "A", "\u0392": "B", "\u0395": "E",
  "\u0396": "Z", "\u0397": "H", "\u0399": "I", "\u039a": "K", "\u039c": "M", "\u039d": "N", "\u039f": "O",
  "\u03a1": "P", "\u03a4": "T", "\u03a5": "Y", "\u03a7": "X", "\u03b1": "a", "\u03b5": "e", "\u03b9": "i",
  "\u03ba": "k", "\u03bd": "v", "\u03bf": "o", "\u03c1": "p", "\u03c4": "t", "\u03c5": "u", "\u03c7": "x",
  "\u0131": "i", "\u0269": "i",
};

/**
 * The comparison key for a name: NFKC, look-alike letters mapped to Latin,
 * lower case, only letters and digits, then l and 1 read as i and 0 as o.
 */
export const nameKey = (name: string): string =>
  Array.from(name.normalize("NFKC"), (c) => LOOKALIKES[c] ?? c)
    .join("")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .replace(/[l1]/g, "i")
    .replace(/0/g, "o");

const RESERVED_KEYS = new Set(RESERVED_NAMES.map(nameKey));

/** Why a display name is refused, or undefined when it is fine. */
export function displayNameProblem(name: string): string | undefined {
  if (/[\p{Cc}\p{Cf}]/u.test(name)) return "Names cannot hold line breaks or hidden characters.";
  if (RESERVED_KEYS.has(nameKey(name))) return "That name is kept for NIL TV staff posts. Use your own name.";
  return undefined;
}

/**
 * The first name that passes the display-name rules, for names that do not
 * come from a request body: the sign-up account, an application, an email.
 */
export function firstSafeName(candidates: readonly (string | null | undefined)[], fallback = "Portal member"): string {
  for (const raw of candidates) {
    const name = (raw ?? "").trim().slice(0, 80).trim();
    if (name && !displayNameProblem(name)) return name;
  }
  return fallback;
}

/** A member's display name: 1 to 80 characters, no control or format characters, not a staff label. */
export const DisplayName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .superRefine((name, ctx) => {
    const problem = displayNameProblem(name);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

export const PortalMeUpdate = z.object({
  name: DisplayName.optional(),
  timezone: z.string().max(64).optional(),
  notify: NotifyPrefsUpdate.optional(),
  /** staff and admins only */
  desks: z.array(Desk).optional(),
});
export type PortalMeUpdate = z.infer<typeof PortalMeUpdate>;

export const MemberListResponse = z.object({ members: z.array(PortalMember) });
export type MemberListResponse = z.infer<typeof MemberListResponse>;

/**
 * An accepted athlete with no confirmed niltv.com account yet. Not a member:
 * they cannot sign in, so staff see them on Athletes as No account yet.
 */
export const PendingAthlete = z.object({
  /** dashboard applications.id */
  applicationId: z.number().int(),
  email: z.string(),
  name: z.string(),
  campus: z.string().optional(),
  school: z.string().optional(),
  sport: z.string().optional(),
  firstSeenAt: IsoDate,
  /** when the last invite was queued */
  invitedAt: IsoDate.optional(),
  /** when an invite really went out; until then it is retried once a day */
  sentAt: IsoDate.optional(),
  /** early rows only: onboarding stage when last seen. Absent on an accepted row. */
  stage: ApplicantStage.optional(),
  international: z.boolean().optional(),
  /**
   * An admin invited them before onboarding was accepted. The roster sync
   * keeps the row while the application is still in an early stage.
   */
  early: z.boolean().optional(),
});
export type PendingAthlete = z.infer<typeof PendingAthlete>;

export const PendingAthletesResponse = z.object({ pending: z.array(PendingAthlete) });
export type PendingAthletesResponse = z.infer<typeof PendingAthletesResponse>;

/** One niltv.com athlete application, with what is still missing before portal access. */
export const PortalApplicant = z.object({
  /** dashboard applications.id */
  applicationId: z.number().int(),
  name: z.string(),
  email: z.string(),
  campus: z.string().optional(),
  school: z.string().optional(),
  sport: z.string().optional(),
  appliedAt: IsoDate.optional(),
  stage: ApplicantStage,
  /** international athletes skip Stripe */
  international: z.boolean(),
  /** a confirmed niltv.com account with a verified email matches the application, or a member is already linked */
  hasAccount: z.boolean(),
  /** the portal member for this application, once the roster sync made one */
  memberSub: z.string().optional(),
  memberStatus: PortalMemberStatus.optional(),
  /** when the last invite to create an account was queued, and when one really went out */
  invitedAt: IsoDate.optional(),
  inviteSentAt: IsoDate.optional(),
});
export type PortalApplicant = z.infer<typeof PortalApplicant>;

export const ApplicantsResponse = z.object({ applicants: z.array(PortalApplicant) });
export type ApplicantsResponse = z.infer<typeof ApplicantsResponse>;

/** Admins invite applicants to create an account, one or several at once. */
/** At most one batch per call: each invite is a few round trips, and the call has seconds. */
export const APPLICANT_INVITE_BATCH = 25;

export const ApplicantInviteRequest = z.object({
  applicationIds: z.array(z.number().int().positive()).min(1).max(APPLICANT_INVITE_BATCH),
});
export type ApplicantInviteRequest = z.infer<typeof ApplicantInviteRequest>;

/**
 * sent: queued. wait: one already went out in the last 24 hours. member:
 * already in the portal. ineligible: not reviewed yet, declined, or unknown.
 * failed: could not be queued; try again.
 */
export const ApplicantInviteOutcome = z.enum(["sent", "wait", "member", "ineligible", "failed"]);
export type ApplicantInviteOutcome = z.infer<typeof ApplicantInviteOutcome>;

export const ApplicantInviteResponse = z.object({
  results: z.array(z.object({ applicationId: z.number().int(), outcome: ApplicantInviteOutcome })),
});
export type ApplicantInviteResponse = z.infer<typeof ApplicantInviteResponse>;

/** An admin connects a pending athlete to the account they really use. */
export const PendingLinkRequest = z.object({ email: z.string().email().max(254) });
export type PendingLinkRequest = z.infer<typeof PendingLinkRequest>;

/** Add someone who already has a niltv.com account. */
export const MemberAddRequest = z.object({
  email: z.string().trim().toLowerCase().email(),
  role: PortalRole,
  name: DisplayName.optional(),
  note: z.string().trim().max(120).optional(),
  desks: z.array(Desk).optional(),
  campus: z.string().optional(),
  sport: z.string().optional(),
});
export type MemberAddRequest = z.infer<typeof MemberAddRequest>;

/**
 * Someone staff added who has no confirmed niltv.com account yet
 * (PORTAL#INVITES / EMAIL#{email}). They get an email to create one on
 * niltv.com, and their first portal sign-in with this address makes them a
 * member with these details.
 */
export const MemberInvite = z.object({
  email: z.string(),
  role: PortalRole,
  name: z.string().optional(),
  note: z.string().optional(),
  desks: z.array(Desk).default([]),
  campus: z.string().optional(),
  sport: z.string().optional(),
  invitedBySub: z.string(),
  invitedByName: z.string().optional(),
  invitedAt: IsoDate,
  /** when the invite email was last queued; resends wait INVITE_RESEND_MS */
  queuedAt: IsoDate.optional(),
  /** when an invite email really went out */
  sentAt: IsoDate.optional(),
});
export type MemberInvite = z.infer<typeof MemberInvite>;

/** POST /v1/members answers 202 with this when the email has no account yet. */
export const MemberInviteResponse = z.object({ invite: MemberInvite });
export type MemberInviteResponse = z.infer<typeof MemberInviteResponse>;

export const MemberInvitesResponse = z.object({ invites: z.array(MemberInvite) });
export type MemberInvitesResponse = z.infer<typeof MemberInvitesResponse>;

/** A member invite email goes out at most once an hour per address. */
export const INVITE_RESEND_MS = 60 * 60 * 1000;

export const MemberUpdateRequest = z.object({
  role: PortalRole.optional(),
  status: PortalMemberStatus.optional(),
  name: DisplayName.optional(),
  note: z.string().trim().max(120).optional(),
  desks: z.array(Desk).optional(),
  campus: z.string().nullable().optional(),
  sport: z.string().nullable().optional(),
});
export type MemberUpdateRequest = z.infer<typeof MemberUpdateRequest>;

/** PORTAL#CONFIG / META — admin settings. */
export const PortalSettings = z.object({
  /** who gets the email when a message lands in each desk */
  deskEmails: z.record(Desk, z.array(z.string().email())).default({}),
  /** where the Help form goes */
  supportEmail: z.string().email().default("support@niltv.com"),
  /** off while testing: accepted athletes wait as "ready" until an admin enables them */
  autoEnableAthletes: z.boolean().default(false),
  /** send the welcome email on access, and the one invite to accepted athletes with no account */
  welcomeEmail: z.boolean().default(false),
  /**
   * Off while testing. Summary emails for unseen activity, staff desk
   * alerts, important announcements and last-minute schedule changes.
   * Help, page change requests and approval interest always email staff.
   */
  activityEmails: z.boolean().default(false),
  /** Off while testing. Phone and browser notifications (web push). */
  webPush: z.boolean().default(false),
});
export type PortalSettings = z.infer<typeof PortalSettings>;

/* ── Push devices (web push) ───────────────────────────────────────────────── */

/**
 * The push services browsers hand out endpoints for. Anything else is
 * refused, so the notifier only ever calls these hosts.
 */
const PUSH_SERVICE_HOSTS = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge on Android, Samsung Internet, Opera, Brave
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /^web\.push\.apple\.com$/, // Safari on Mac, iPhone and iPad (Home Screen web apps)
  /\.notify\.windows\.com$/, // Edge on Windows
];

export function isPushServiceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.port && PUSH_SERVICE_HOSTS.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

export const PushSubscribeRequest = z.object({
  endpoint: z.string().max(2048).refine(isPushServiceUrl, "Not a browser push service."),
  keys: z.object({
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}={0,2}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{16,24}={0,2}$/),
  }),
  /** "iPhone", "Chrome on Mac": how the device reads in Account */
  label: z.string().trim().max(60).optional(),
});
export type PushSubscribeRequest = z.infer<typeof PushSubscribeRequest>;

/** Remove this browser (by endpoint) or a listed device (by id). */
export const PushRemoveRequest = z
  .object({ endpoint: z.string().max(2048).optional(), id: z.string().max(64).optional() })
  .refine((r) => Boolean(r.endpoint || r.id), "endpoint or id");
export type PushRemoveRequest = z.infer<typeof PushRemoveRequest>;

export const PushDevice = z.object({
  id: z.string(),
  label: z.string(),
  createdAt: IsoDate,
  lastSentAt: IsoDate.optional(),
});
export type PushDevice = z.infer<typeof PushDevice>;

export const PushDevicesResponse = z.object({ devices: z.array(PushDevice) });
export type PushDevicesResponse = z.infer<typeof PushDevicesResponse>;

/* ── Conversations ─────────────────────────────────────────────────────────── */

export const ConvKind = z.enum(["channel", "group", "desk"]);
export type ConvKind = z.infer<typeof ConvKind>;

export const ChannelScope = z.discriminatedUnion("type", [
  z.object({ type: z.literal("announcements") }),
  z.object({ type: z.literal("everyone") }),
  z.object({ type: z.literal("campus"), campus: z.string() }),
  z.object({ type: z.literal("sport"), sport: z.string() }),
]);
export type ChannelScope = z.infer<typeof ChannelScope>;

export const ConversationSummary = z.object({
  id: z.string(),
  kind: ConvKind,
  title: z.string(),
  /** one line under the title: "Every athlete", "Private between you and the Content team" */
  about: z.string().default(""),
  scope: ChannelScope.optional(),
  desk: Desk.optional(),
  /** desk threads: the athlete or guest on the other side */
  person: PortalPerson.optional(),
  /** only staff may post */
  staffOnly: z.boolean().default(false),
  memberCount: z.number().int().nonnegative().default(0),
  seq: z.number().int().nonnegative().default(0),
  lastMessageAt: IsoDate.optional(),
  lastPreview: z.string().optional(),
  unread: z.number().int().nonnegative().default(0),
  /** an unread message @mentions the viewer */
  mentioned: z.boolean().default(false),
  muted: z.boolean().default(false),
  /**
   * Desk threads, staff who answer that desk only: when the member's oldest
   * unanswered message arrived. Absent once any staff member replies.
   */
  waitingSince: IsoDate.optional(),
});
export type ConversationSummary = z.infer<typeof ConversationSummary>;

export const InboxResponse = z.object({ conversations: z.array(ConversationSummary) });
export type InboxResponse = z.infer<typeof InboxResponse>;

export const ConversationDetail = ConversationSummary.extend({
  /** groups and desks list everyone; channels list staff-only for size */
  members: z.array(PortalPerson).default([]),
});
export type ConversationDetail = z.infer<typeof ConversationDetail>;

/* ── message attachments ─────────────────────────────────────────────── */

/** Photos show in the thread. GIF is left out for now. */
export const MESSAGE_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const MAX_MESSAGE_IMAGE_BYTES = 25 * 1024 ** 2;
export const MAX_MESSAGE_FILE_BYTES = 100 * 1024 ** 2;
export const MAX_MESSAGE_ATTACHMENTS = 10;

export const AttachmentKind = z.enum(["image", "file"]);
export type AttachmentKind = z.infer<typeof AttachmentKind>;

/** How a file goes out: a photo shows inline, anything else is a download card. */
export const attachmentKind = (type: string): AttachmentKind =>
  (MESSAGE_IMAGE_TYPES as readonly string[]).includes(type.toLowerCase()) ? "image" : "file";

export const attachmentLimit = (kind: AttachmentKind): number =>
  kind === "image" ? MAX_MESSAGE_IMAGE_BYTES : MAX_MESSAGE_FILE_BYTES;

/** What the portal can show in place, like other messaging apps. Everything else downloads. */
export const PreviewKind = z.enum(["image", "video", "audio", "pdf", "text"]);
export type PreviewKind = z.infer<typeof PreviewKind>;

/** By file extension: the preview and the only type it is ever served as. */
export const PREVIEWABLE: Readonly<Record<string, { preview: PreviewKind; type: string }>> = {
  jpg: { preview: "image", type: "image/jpeg" },
  jpeg: { preview: "image", type: "image/jpeg" },
  png: { preview: "image", type: "image/png" },
  webp: { preview: "image", type: "image/webp" },
  gif: { preview: "image", type: "image/gif" },
  avif: { preview: "image", type: "image/avif" },
  mp4: { preview: "video", type: "video/mp4" },
  m4v: { preview: "video", type: "video/mp4" },
  mov: { preview: "video", type: "video/mp4" },
  webm: { preview: "video", type: "video/webm" },
  mp3: { preview: "audio", type: "audio/mpeg" },
  m4a: { preview: "audio", type: "audio/mp4" },
  aac: { preview: "audio", type: "audio/aac" },
  wav: { preview: "audio", type: "audio/wav" },
  ogg: { preview: "audio", type: "audio/ogg" },
  oga: { preview: "audio", type: "audio/ogg" },
  pdf: { preview: "pdf", type: "application/pdf" },
  txt: { preview: "text", type: "text/plain; charset=utf-8" },
  md: { preview: "text", type: "text/plain; charset=utf-8" },
  csv: { preview: "text", type: "text/plain; charset=utf-8" },
  tsv: { preview: "text", type: "text/plain; charset=utf-8" },
  json: { preview: "text", type: "text/plain; charset=utf-8" },
  log: { preview: "text", type: "text/plain; charset=utf-8" },
};

export const previewFor = (name: string): { preview: PreviewKind; type: string } | undefined => {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? undefined : PREVIEWABLE[name.slice(dot + 1).toLowerCase()];
};

export const MessageAttachment = z.object({
  id: z.string(),
  kind: AttachmentKind,
  name: z.string(),
  size: z.number().int().nonnegative(),
  type: z.string(),
  /** a short-lived link that downloads the file; absent when the message is hidden from this viewer */
  url: z.string().optional(),
  /** how the viewer shows it in place; absent when it can only be downloaded */
  preview: PreviewKind.optional(),
  /** a short-lived link served for showing in place, with a fixed safe type */
  previewUrl: z.string().optional(),
});
export type MessageAttachment = z.infer<typeof MessageAttachment>;

export const AttachmentStartRequest = z
  .object({
    name: z.string().trim().min(1).max(255),
    size: z.number().int().positive(),
    type: z.string().trim().max(255).default(""),
  })
  .refine((r) => r.size <= attachmentLimit(attachmentKind(r.type)), { message: "too large", path: ["size"] });
export type AttachmentStartRequest = z.infer<typeof AttachmentStartRequest>;

export const AttachmentStartResponse = z.object({
  id: z.string(),
  kind: AttachmentKind,
  uploadUrl: z.string(),
  /** headers the upload must send exactly as given */
  headers: z.record(z.string()),
});
export type AttachmentStartResponse = z.infer<typeof AttachmentStartResponse>;

export const PortalMessage = z.object({
  id: z.string(),
  convId: z.string(),
  seq: z.number().int().nonnegative(),
  /** what this viewer sees: staff post as "NIL TV Team" or their desk to everyone but staff */
  authorName: z.string(),
  authorRole: PortalRole,
  /** staff viewers only: the person behind a team or desk post */
  staffName: z.string().optional(),
  /** staff viewers on desk threads only: the author's account email, so a borrowed name cannot hide who wrote */
  authorEmail: z.string().optional(),
  mine: z.boolean(),
  body: z.string(),
  at: IsoDate,
  hidden: z.boolean().default(false),
  /** subs this message @mentions */
  mentions: z.array(z.string()).default([]),
  /** staff flagged an announcement as important: it emails everyone right away */
  important: z.boolean().default(false),
  attachments: z.array(MessageAttachment).default([]),
});
export type PortalMessage = z.infer<typeof PortalMessage>;

export const MessagesResponse = z.object({
  messages: z.array(PortalMessage),
  /** pass as ?before= for the next older page; absent at the start of the thread */
  before: z.string().optional(),
  /** the thread's newest sequence number, shown or not: reading it clears the unread count */
  lastSeq: z.number().int().nonnegative().optional(),
});
export type MessagesResponse = z.infer<typeof MessagesResponse>;

export const MENTION_LIMIT = 20;

export const SendMessageRequest = z
  .object({
    clientMsgId: z.string().min(8).max(64),
    /** Markdown. May be empty when the message carries attachments. */
    body: z.string().trim().max(4000),
    /** subs picked from the @ list; the server drops anyone who cannot read the thread */
    mentions: z.array(z.string().min(1).max(128)).max(MENTION_LIMIT).default([]),
    /** staff, Announcements only */
    important: z.boolean().default(false),
    /** uploads started with POST .../attachments and finished by this sender */
    attachmentIds: z.array(z.string().min(1).max(64)).max(MAX_MESSAGE_ATTACHMENTS).default([]),
  })
  .refine((r) => r.body.length > 0 || r.attachmentIds.length > 0, { message: "empty message", path: ["body"] });
export type SendMessageRequest = z.infer<typeof SendMessageRequest>;

export const ReadRequest = z.object({ seq: z.number().int().nonnegative() });

/** GET /v1/conversations/{id}/people?q= : who the @ list offers (groups and channels). */
export const PeopleResponse = z.object({ people: z.array(PortalPerson) });
export type PeopleResponse = z.infer<typeof PeopleResponse>;

/** Staff hide or unhide one message. */
export const HideMessageRequest = z.object({ hidden: z.boolean().default(true) });
export type HideMessageRequest = z.infer<typeof HideMessageRequest>;

/** The reply to writes with nothing to return; `duplicate` = a resent message that had already landed. */
export const PortalAck = z.object({ status: z.literal("ok"), duplicate: z.boolean().optional() });
export type PortalAck = z.infer<typeof PortalAck>;
export const MuteRequest = z.object({ muted: z.boolean() });

/** Athletes and guests open a desk thread for themselves; staff open one with a person. */
export const OpenDeskRequest = z.object({
  desk: Desk,
  personSub: z.string().optional(),
});
export type OpenDeskRequest = z.infer<typeof OpenDeskRequest>;

export const GroupUpsertRequest = z.object({
  title: z.string().trim().min(1).max(60),
  about: z.string().trim().max(200).default(""),
  memberSubs: z.array(z.string()).max(500).default([]),
});
export type GroupUpsertRequest = z.infer<typeof GroupUpsertRequest>;

/* ── Schedule ──────────────────────────────────────────────────────────────── */

export const PortalEventKind = z.enum(["gaming", "stream", "shoot", "meeting", "other"]);
export type PortalEventKind = z.infer<typeof PortalEventKind>;

export const EVENT_KIND_LABELS: Record<PortalEventKind, string> = {
  gaming: "Gaming session",
  stream: "Live stream",
  shoot: "Content shoot",
  meeting: "Meeting",
  other: "Event",
};

/** Who an event or poll is for. "everyone" = every athlete plus staff. */
export const Audience = z.discriminatedUnion("type", [
  z.object({ type: z.literal("everyone") }),
  z.object({ type: z.literal("campus"), campus: z.string() }),
  z.object({ type: z.literal("sport"), sport: z.string() }),
  z.object({ type: z.literal("group"), convId: z.string() }),
  z.object({ type: z.literal("people"), subs: z.array(z.string()).min(1).max(500) }),
]);
export type Audience = z.infer<typeof Audience>;

export const PortalEventStatus = z.enum(["poll", "set", "cancelled"]);
export type PortalEventStatus = z.infer<typeof PortalEventStatus>;

export const TimeOption = z.object({
  id: z.string(),
  startsAt: IsoDate,
  endsAt: IsoDate.optional(),
});
export type TimeOption = z.infer<typeof TimeOption>;

export const RsvpStatus = z.enum(["going", "maybe", "no"]);
export type RsvpStatus = z.infer<typeof RsvpStatus>;

export const PortalEvent = z.object({
  id: z.string(),
  title: z.string(),
  kind: PortalEventKind,
  description: z.string().default(""),
  location: z.string().optional(),
  streamUrl: z.string().optional(),
  status: PortalEventStatus,
  /** poll: the times to pick from; set: one option, the locked time */
  options: z.array(TimeOption),
  /** set events: the locked option */
  lockedOptionId: z.string().optional(),
  audience: Audience,
  audienceLabel: z.string(),
  createdByName: z.string(),
  createdAt: IsoDate,
  updatedAt: IsoDate.optional(),
  myVotes: z.array(z.string()).default([]),
  /** the member has answered these times; a saved answer with no picks means none work */
  myAnswered: z.boolean().default(false),
  myRsvp: RsvpStatus.optional(),
  /** staff only: who picked each option */
  votes: z.array(z.object({ optionId: z.string(), people: z.array(PortalPerson) })).optional(),
  /** staff only: replies to a set event */
  rsvps: z.array(z.object({ person: PortalPerson, status: RsvpStatus })).optional(),
  /** staff only: said none of the times work */
  noneWork: z.array(PortalPerson).optional(),
  /** staff only: the first invitees who have not answered; waitingCount is all of them */
  waiting: z.array(PortalPerson).optional(),
  waitingCount: z.number().int().nonnegative().optional(),
  /** when staff last sent a reminder */
  remindedAt: IsoDate.optional(),
  invitedCount: z.number().int().nonnegative().default(0),
});
export type PortalEvent = z.infer<typeof PortalEvent>;

export const EventsResponse = z.object({ events: z.array(PortalEvent) });
export type EventsResponse = z.infer<typeof EventsResponse>;

export const EventUpsertRequest = z.object({
  title: z.string().trim().min(1).max(100),
  kind: PortalEventKind,
  description: z.string().trim().max(2000).default(""),
  location: z.string().trim().max(200).optional(),
  streamUrl: z.string().trim().url().max(500).optional(),
  audience: Audience,
  /** one time = a set event; two or more = a time poll */
  options: z.array(z.object({ startsAt: IsoDate, endsAt: IsoDate.optional() })).min(1).max(12),
});
export type EventUpsertRequest = z.infer<typeof EventUpsertRequest>;

export const EventActionRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("lock"), optionId: z.string() }),
  z.object({ action: z.literal("cancel") }),
  z.object({ action: z.literal("reopen") }),
  z.object({ action: z.literal("remind") }),
  z.object({ action: z.literal("vote"), optionIds: z.array(z.string()).max(12) }),
  z.object({ action: z.literal("rsvp"), status: RsvpStatus }),
]);
export type EventActionRequest = z.infer<typeof EventActionRequest>;

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
/** Half-hour rows from 6 AM to midnight, as "0600" ... "2330". */
export const DAY_TIMES: readonly string[] = Array.from({ length: 36 }, (_, i) => {
  const minutes = 360 + i * 30;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}${minutes % 60 === 0 ? "00" : "30"}`;
});

/** "1730" -> "5:30 PM" */
export function dayTimeLabel(time: string): string {
  const hour = Number(time.slice(0, 2));
  return `${hour % 12 || 12}:${time.slice(2)} ${hour < 12 ? "AM" : "PM"}`;
}

/** "thu-1730": a weekday and a half hour, in the member's own time zone. */
export const AvailabilitySlot = z.string().regex(/^(mon|tue|wed|thu|fri|sat|sun)-(0[6-9]|1\d|2[0-3])(00|30)$/);

/** Saved rows from when the week was four blocks a day. */
const OLD_BLOCKS: Record<string, readonly [string, string]> = {
  morning: ["0600", "1200"],
  afternoon: ["1200", "1700"],
  evening: ["1700", "2100"],
  late: ["2100", "2400"],
};

export function upgradeSlots(slots: unknown): string[] {
  if (!Array.isArray(slots)) return [];
  const out = new Set<string>();
  for (const slot of slots) {
    if (typeof slot !== "string") continue;
    const [day, block] = slot.split("-") as [string, string];
    const range = OLD_BLOCKS[block];
    if (!range) out.add(slot);
    else for (const t of DAY_TIMES) if (t >= range[0] && t < range[1]) out.add(`${day}-${t}`);
  }
  return [...out].filter((s) => AvailabilitySlot.safeParse(s).success);
}

export const Availability = z.object({
  slots: z.array(AvailabilitySlot).max(WEEKDAYS.length * DAY_TIMES.length),
  timezone: z.string().max(64).optional(),
  updatedAt: IsoDate.optional(),
});
export type Availability = z.infer<typeof Availability>;

export const AvailabilityHeatmap = z.object({
  /** members in the audience who have set their availability */
  responded: z.number().int().nonnegative(),
  invited: z.number().int().nonnegative(),
  cells: z.array(z.object({ slot: AvailabilitySlot, count: z.number().int(), names: z.array(z.string()) })),
});
export type AvailabilityHeatmap = z.infer<typeof AvailabilityHeatmap>;

/* ── Internal Postings ─────────────────────────────────────────────────────── */

export const InterestStatus = z.enum(["interested", "approved", "declined"]);
export type InterestStatus = z.infer<typeof InterestStatus>;

export const Posting = z.object({
  id: z.string(),
  title: z.string(),
  /** one line for the card */
  about: z.string().default(""),
  /** the full write-up */
  details: z.string().default(""),
  /** on: staff approve each interested athlete and get an email for each one */
  requiresApproval: z.boolean().default(false),
  status: z.enum(["open", "closed"]),
  createdByName: z.string(),
  createdAt: IsoDate,
  updatedAt: IsoDate.optional(),
  interestCount: z.number().int().nonnegative().default(0),
  myInterest: InterestStatus.optional(),
  /** staff only */
  interest: z
    .array(z.object({ person: PortalPerson, email: z.string().optional(), status: InterestStatus, at: IsoDate }))
    .optional(),
});
export type Posting = z.infer<typeof Posting>;

export const PostingsResponse = z.object({ postings: z.array(Posting) });
export type PostingsResponse = z.infer<typeof PostingsResponse>;

export const PostingUpsertRequest = z.object({
  title: z.string().trim().min(1).max(100),
  about: z.string().trim().max(200).default(""),
  details: z.string().trim().max(5000).default(""),
  requiresApproval: z.boolean().default(false),
  status: z.enum(["open", "closed"]).default("open"),
});
export type PostingUpsertRequest = z.infer<typeof PostingUpsertRequest>;

export const PostingActionRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("interest"), interested: z.boolean() }),
  z.object({ action: z.literal("decide"), personSub: z.string(), status: z.enum(["approved", "declined"]) }),
]);
export type PostingActionRequest = z.infer<typeof PostingActionRequest>;

/* ── Content Hub ───────────────────────────────────────────────────────────── */

export const AskFormat = z.enum(["short", "long"]);
export type AskFormat = z.infer<typeof AskFormat>;

export const ASK_FORMAT_LABELS: Record<AskFormat, string> = { short: "Short form", long: "Long form" };

/** Who an ask is for. Asks go to athletes, so groups and hand-picked people do not apply. */
export const AskAudience = z.discriminatedUnion("type", [
  z.object({ type: z.literal("everyone") }),
  z.object({ type: z.literal("campus"), campus: z.string().min(1) }),
  z.object({ type: z.literal("sport"), sport: z.string().min(1) }),
]);
export type AskAudience = z.infer<typeof AskAudience>;

/**
 * requested -> claimed -> submitted -> delivered, with staff able to send
 * a submission back (changes) and to decline a request (declined).
 */
export const ClaimStatus = z.enum(["requested", "claimed", "submitted", "changes", "delivered", "declined"]);
export type ClaimStatus = z.infer<typeof ClaimStatus>;

export const MAX_SUBMISSION_BYTES = 2 * 1024 ** 3;
export const MAX_SUBMISSION_FILES = 10;
/** Upload part size: 128 parts at most, and a dropped connection loses one part. */
export const SUBMISSION_PART_BYTES = 16 * 1024 ** 2;

export const submissionParts = (size: number): number => Math.ceil(size / SUBMISSION_PART_BYTES);

/** Video, audio and photos. SVG can carry script, so it is out. */
export const submissionTypeAllowed = (type: string): boolean =>
  /^(video|audio|image)\/[\w.+-]+$/i.test(type) && !/svg/i.test(type);

export const SubmissionFile = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  type: z.string(),
  at: IsoDate,
});
export type SubmissionFile = z.infer<typeof SubmissionFile>;

const ClaimFields = {
  status: ClaimStatus,
  at: IsoDate,
  /** from the athlete, with the submission */
  note: z.string().default(""),
  /** from staff, with Needs changes */
  reviewNote: z.string().default(""),
  files: z.array(SubmissionFile).default([]),
};

export const MyClaim = z.object(ClaimFields);
export type MyClaim = z.infer<typeof MyClaim>;

export const AskClaim = z.object({ ...ClaimFields, person: PortalPerson, email: z.string().optional() });
export type AskClaim = z.infer<typeof AskClaim>;

export const Ask = z.object({
  id: z.string(),
  title: z.string(),
  format: AskFormat,
  /** Markdown */
  description: z.string().default(""),
  /** short-lived links for the images the description uploads, by id */
  images: z.record(z.string()).default({}),
  audience: AskAudience,
  audienceLabel: z.string(),
  /** on: staff approve each claim before the athlete starts */
  requiresApproval: z.boolean().default(false),
  status: z.enum(["open", "closed"]),
  createdByName: z.string(),
  createdAt: IsoDate,
  updatedAt: IsoDate.optional(),
  myClaim: MyClaim.optional(),
  /** staff only */
  claims: z.array(AskClaim).optional(),
});
export type Ask = z.infer<typeof Ask>;

export const AsksResponse = z.object({ asks: z.array(Ask) });
export type AsksResponse = z.infer<typeof AsksResponse>;

export const AskUpsertRequest = z.object({
  title: z.string().trim().min(1).max(100),
  format: AskFormat,
  description: z.string().trim().max(5000).default(""),
  audience: AskAudience,
  requiresApproval: z.boolean().default(false),
  status: z.enum(["open", "closed"]).default("open"),
});
export type AskUpsertRequest = z.infer<typeof AskUpsertRequest>;

export const AskActionRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("claim") }),
  /** give it back */
  z.object({ action: z.literal("release") }),
  z.object({ action: z.literal("decide"), personSub: z.string(), approved: z.boolean() }),
  z.object({ action: z.literal("submit"), note: z.string().trim().max(1000).default("") }),
  z.object({
    action: z.literal("review"),
    personSub: z.string(),
    outcome: z.enum(["delivered", "changes"]),
    note: z.string().trim().max(1000).default(""),
  }),
]);
export type AskActionRequest = z.infer<typeof AskActionRequest>;

/** Images staff put in a description. Photos only, unlike submissions. */
export const ASK_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
export const MAX_ASK_IMAGE_BYTES = 10 * 1024 ** 2;

export const AskImageRequest = z.object({
  type: z.enum(ASK_IMAGE_TYPES),
  size: z.number().int().positive().max(MAX_ASK_IMAGE_BYTES),
});
export type AskImageRequest = z.infer<typeof AskImageRequest>;

export const AskImageResponse = z.object({ id: z.string(), uploadUrl: z.string(), url: z.string() });
export type AskImageResponse = z.infer<typeof AskImageResponse>;

export const UploadStartRequest = z.object({
  name: z.string().trim().min(1).max(255),
  size: z.number().int().positive().max(MAX_SUBMISSION_BYTES),
  type: z.string().max(100),
});
export type UploadStartRequest = z.infer<typeof UploadStartRequest>;

/** `doneParts` is what already arrived: an upload picked up again skips those. */
export const UploadStartResponse = z.object({ fileId: z.string(), doneParts: z.array(z.number().int().positive()) });
export type UploadStartResponse = z.infer<typeof UploadStartResponse>;

export const UploadPartRequest = z.object({ partNumber: z.number().int().positive() });
export type UploadPartRequest = z.infer<typeof UploadPartRequest>;

export const FileUrlResponse = z.object({ url: z.string() });
export type FileUrlResponse = z.infer<typeof FileUrlResponse>;

/* ── Page change requests and Help ─────────────────────────────────────────── */

export const PortalRequestStatus = z.enum(["open", "done", "declined"]);
export type PortalRequestStatus = z.infer<typeof PortalRequestStatus>;

export const PortalRequest = z.object({
  id: z.string(),
  kind: z.literal("page_change"),
  body: z.string(),
  link: z.string().optional(),
  status: PortalRequestStatus,
  person: PortalPerson,
  createdAt: IsoDate,
  staffNote: z.string().optional(),
  resolvedAt: IsoDate.optional(),
  resolvedByName: z.string().optional(),
});
export type PortalRequest = z.infer<typeof PortalRequest>;

export const PortalRequestsResponse = z.object({ requests: z.array(PortalRequest) });
export type PortalRequestsResponse = z.infer<typeof PortalRequestsResponse>;

export const PortalRequestCreate = z.object({
  body: z.string().trim().min(5).max(4000),
  link: z.string().trim().url().max(500).optional(),
});
export type PortalRequestCreate = z.infer<typeof PortalRequestCreate>;

export const PortalRequestUpdate = z.object({
  status: PortalRequestStatus,
  staffNote: z.string().trim().max(1000).optional(),
});
export type PortalRequestUpdate = z.infer<typeof PortalRequestUpdate>;

export const HelpTopic = z.enum(["account", "payments", "content", "technical", "other"]);
export type HelpTopic = z.infer<typeof HelpTopic>;

export const HelpRequest = z.object({
  topic: HelpTopic.default("other"),
  message: z.string().trim().min(5).max(5000),
});
export type HelpRequest = z.infer<typeof HelpRequest>;

/* ── My posts ──────────────────────────────────────────────────────────────── */

export const MyPost = z.object({
  id: z.string(),
  title: z.string(),
  posterUrl: z.string().optional(),
  channelId: z.string().optional(),
  publishedAt: IsoDate.optional(),
  views: z.number().int().nonnegative().default(0),
});
export type MyPost = z.infer<typeof MyPost>;

export const MyPostsResponse = z.object({
  /** false when no niltv.com profile is linked to this athlete yet */
  linked: z.boolean(),
  posts: z.array(MyPost),
});
export type MyPostsResponse = z.infer<typeof MyPostsResponse>;

/* ── Errors ────────────────────────────────────────────────────────────────── */

export const PortalErrorCode = z.enum([
  "NOT_MEMBER", // signed in, but no active portal access
  "FORBIDDEN", // role does not allow this
  "NO_ACCOUNT", // add by email: no niltv.com account with that email
  "STAFF_ONLY", // post in a staff-only channel
  "CONFLICT",
]);
export type PortalErrorCode = z.infer<typeof PortalErrorCode>;
