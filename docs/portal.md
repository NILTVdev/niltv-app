# NIL TV Portal

The signed-in workspace at portal.niltv.com (portal-dev.niltv.com on dev) for
athletes, guest collaborators and staff: messaging, schedule, internal
postings, the Content Hub, page change requests and help.

| Piece | Where |
|---|---|
| API contract and permission table | `types/src/portal.ts` |
| API stack | `backend/lib/portal-stack.ts` (`niltv-{stage}-portal`) |
| Handlers | `backend/src/handlers/portal/` |
| Shared logic | `backend/src/lib/portal/` |
| Web app | `portal/` (Vite + React) |
| Scripts | `backend/scripts/portal-grant.ts`, `backend/scripts/portal-smoke.ts`, `backend/scripts/portal-vapid.ts` |

## Who can sign in

Everyone signs in with their niltv.com account (the website's Cognito client).
It is one account: a password changed or reset on either site changes it for
both. The public sign-up is on niltv.com. The portal also has a Create account
form, but it is not public: it opens only from an invite link that names the
address (`/create-account?email=...`), with that address fixed, and sends the
same sign-up as niltv.com (name, email, password, birthdate; the pool's
pre-sign-up trigger refuses anyone under 13). Sign-in has no create link, and
no screen tells people how to get access. A sign-in alone gets nothing: the portal needs an active `USER#{sub} / PORTAL` row. Roles are
`athlete`, `guest`, `staff` and `admin`.

Both sign-up forms (portal and niltv.com) show the same three opt-ins: emails,
texts (with a mobile number) and brand-partner offers. Each is separate,
unticked and optional. They travel as Cognito ClientMetadata on the confirm
call, and the post-confirmation trigger stores them on `USER#{sub} / META` as
`consents` (plus `phone` with texts; `backend/src/lib/consents.ts`). The
wording lives in `portal/src/lib/signup.ts` and in niltv-web `assets/js/app.js`;
change both together and bump `SIGNUP_CONSENT_VERSION`.

- **Invites.** Staff add people by email on Team (staff, admin) or Guests.
  With a confirmed account they are added at once. Without one,
  `POST /v1/members` answers 202 and saves an invite
  (`PORTAL#INVITES / EMAIL#{email}`) with the role and details given, and the
  notifier emails a link to the portal's `/create-account?email=...`. A session
  saved in that browser for another address is signed out there first. If the
  address already has an account, the form says so and switches to sign-in.
  After the email code the form signs them in. Older invite links on niltv.com
  (`?account=create&email=...&next=portal`) forward to the same portal form.
  The first portal request from an
  account whose verified email matches the invite makes them a member and
  clears the invite (`lib/portal/join.ts`). Team and Guests list open invites
  with Resend (at most once an hour) and Cancel. A sign-up left unfinished on
  the address for over an hour is cleared when the invite goes out.

- **Athletes** come from dashboard onboarding. On prod, every 30 minutes
  `portal-roster-sync` reads accepted applications (agreement signed and
  Stripe complete, or international) and matches each to the niltv.com
  account with the same email. The application's college email is never used:
  it is free text, so it cannot pick an account. While `autoEnableAthletes` is
  off they wait as `ready` and an admin enables them in Athletes. Turn it on in
  Team & access once testing is done, together with `welcomeEmail`, because a
  welcome only goes out at the moment of release. The next run releases everyone
  already waiting. It never touches a disabled athlete.
- **Accepted athletes with no account** go on a pending list instead. Staff see
  them on Athletes under the No account yet status. Once `welcomeEmail` is on,
  the sync sends each one an invite, retried daily until one really goes out.
  An admin can also send one by hand, whatever the switch says, at most once a
  day per person. The invite links to the portal's Create account form for
  that address (`/create-account?email=...`), as staff invites do. Their first
  portal request with that verified email connects them at once (as the sync
  would: `ready` until `autoEnableAthletes` is on) and clears the row;
  otherwise the next sync does. If they used another address, an admin links
  it from the same row.
- **Applicants** (the first tab on Athletes) lists every niltv.com application
  that is not declined, live from the dashboard (`GET /v1/athletes/applicants`),
  with five checks: niltv.com account, application approved, agreement signed,
  Stripe set up (skipped for international athletes) and portal access. Review,
  the agreement and Stripe stay in the dashboard. Once an athlete is accepted and
  the sync has made them a `ready` member, an admin approves them there, which is
  the same as Enable on the roster.
- **Early invites.** An admin can invite applicants from Applicants before
  onboarding is done: anyone approved (`approved`, `agreement_sent`, `signed`,
  `stripe_pending`) or accepted, never one still in review or declined. Invite
  on a row sends one; ticking rows and Invite selected sends several
  (`POST /v1/athletes/applicants/invite`, 25 a call, the portal batches more).
  Each gets the same pending row and invite email as an accepted athlete, at
  most once a day per person. A row for an application not yet accepted carries
  `early`, its `stage` and `international`; the sync keeps it while the
  application is still in one of those stages and moves its stage along. On
  first sign-in they join with full athlete access, plus `onboarding` (the
  stage) and the Stripe state it implies. The sync keeps both current, and Home
  shows a reminder of what is left (the DocuSign email, then the Stripe link)
  with a button to message Athlete support. Once the dashboard accepts them the
  sync clears `onboarding` and the reminder goes. An accepted row or member
  never carries a stage.
- **Unfinished sign-ups** block an address: it cannot sign up again, sign in or
  reset. Someone with the password gets the code step by signing in. Otherwise the
  sync deletes one older than a day on a pending address, and an admin's Send again
  deletes it at once. There is deliberately no way to confirm an account with only
  a code, because whoever made the account holds its password.
- **Guests** are added by staff, by email, and must already have a niltv.com
  account. They see only the groups and events they are added to.
- **Staff and admins** are added by an admin in Team & access. The first
  admin on a stage comes from the script:

  ```
  cd backend
  npx tsx scripts/portal-grant.ts --stage dev --email someone@niltv.com --role admin --desks content,support,payments
  ```

Only a confirmed account with a verified email counts when the portal looks one
up by address (`lib/portal/accounts.ts`). Anyone can type any address into a new
account, so an unproven address never picks up someone else's access. The pool
also holds an email change until the new address is verified (`keepOriginal`),
which needs `niltv-{stage}-foundation` deployed.

## Authorization

Two layers, both fail closed:

1. The HTTP API's JWT authorizer on every route (valid niltv.com sign-in).
2. In every handler, `authorize()` (`lib/portal/access.ts`) loads the
   member row; missing or not `active` is `403 NOT_MEMBER`. Each route then
   checks `portalCan(role, permission)` against `PORTAL_PERMISSIONS`, the same
   table the web app uses to build its menu.

The role is read from the row on every request, never from a token claim, so
removing someone or changing a role applies on their next call. Message
threads also check the membership row on every read and write.

### Write limits

`portalHandler` (`lib/portal/router.ts`) caps some writes per member, with a
counter row at `USER#{sub}` / `LIMIT#{bucket}` (`lib/portal/limits.ts`). Over
the cap, the API answers `429 RATE_LIMITED`: "Too many in a row. Wait a minute
and try again."

| Route | Cap |
|---|---|
| Send a message | 30 a minute |
| Help | 5 an hour |
| Page change request | 5 a day |
| Posting action (interest, decide) | 20 a minute |
| Ask action (claim, submit, review) | 30 a minute |
| Start an upload | 30 a minute |

The write is counted before the route runs, with a conditional update, so
concurrent writes cannot pass the cap. When the route then answers 400 or
above, the router gives the write back in the same window row. The count never
goes below zero. A 429 is not given back, because nothing was taken. A failed
refund only logs `write limit refund failed`, which the swallowed-errors alarm
matches.

Staff get one interest email per athlete per posting, however often the
athlete withdraws and shows interest again. The notify consumer runs at most
5 at a time, which keeps bursts under the SES send rate.

## Data model

All in the stage's single table. Keys are built only in `src/lib/db.ts`.

| Item | Key | Notes |
|---|---|---|
| Member | `USER#{sub} / PORTAL` | role, status, roster fields, desks, notification settings, `lastSeenAt`; GSI1 `PORTAL#MEMBERS` |
| Settings | `PORTAL#CONFIG / META` | desk emails, support email, auto-enable, welcome and invite emails, the two notification switches |
| Pending athlete | `PORTAL#PENDING / APP#{applicationId}` | an accepted or early-invited athlete with no confirmed account: name, email, campus, sport, `firstSeenAt`, `invitedAt`, `sentAt`; early rows add `early`, `stage`, `international` |
| Member invite | `PORTAL#INVITES / EMAIL#{email}` | someone staff added before they had an account: role, name, desks, note, who invited, `queuedAt`, `sentAt` |
| Conversation | `CONV#{id} / META` | `seq` counts messages; GSI1 `CONVS#ALL` or `DESK#{desk}` |
| Message | `CONV#{id} / MSG#{ulid}` | `hidden` for staff moderation |
| Retry guard | `CONV#{id} / CMID#{clientMsgId}` | a resent message lands once |
| Membership | `USER#{sub} / CONV#{id}` | read marker, mute, latest @mention; GSI1 mirror `CONV#{id} / USER#{sub}` lists members |
| Notification state | `USER#{sub} / NOTIFY` | pending summary, backoff counters, today's push count; GSI1 `NOTIFY#DUE` while a summary is pending |
| Push device | `USER#{sub} / PUSH#{id}` | one browser subscription (id = hash of the endpoint) |
| Push owner | `PORTAL#PUSH#{id} / OWNER` | which account last subscribed this browser; a new account takes it over |
| Send record | `PORTAL#SENT#{sqsMessageId} / TO#{address}` | one email per notice and address; `sending` until SES takes it, then `sent` |
| Desk alert state | `PORTAL#NOTIFY / DESK#{desk}` | when the desk was last alerted, the day of the last morning list |
| Event | `PEVENT#{id} / META`, `VOTE#{sub}`, `RSVP#{sub}` | GSI1 `PEVENTS#ALL` |
| Availability | `USER#{sub} / AVAIL` | GSI1 `AVAIL#ALL` |
| Posting | `POSTING#{id} / META`, `INTEREST#{sub}` | GSI1 `POSTINGS#ALL` |
| Page change request | `PREQ#{id} / META` | GSI1 `PREQS#ALL` |

Per-person rows live in the `USER#` partition so `DELETE /v1/me` removes them
with the account. Conversations use the `CONV#` model from the app messaging
plan, so the mobile app can read the same threads later.

## Messaging

- **Channels**: Announcements (staff post only), All athletes, one per campus
  channel, one per sport exactly as the signup form lists it. Active athletes
  join and leave automatically when their campus, sport or status changes
  (`syncChannelMemberships`).
- **Groups**: made by admins; the only threads guests share.
- **Desks**: Content team, Athlete support, Payments. One thread per person
  per desk. Staff answer Content team and Athlete support; only admins see
  Payments; guests cannot open Payments.
- Staff never hold channel memberships. They see every channel and group and
  keep a read marker per thread they open.
- Staff posts read as "NIL TV Team" (or the desk name) to athletes and guests;
  staff see who wrote them.
- A send is one transaction: the message, the retry guard and the `seq` bump,
  guarded by the `seq` it read. Unread = `META.seq - lastReadSeq`.
- The web app polls: the open thread every 5 seconds (`?after=`), the inbox
  every 20 seconds.
- **@mentions** work in groups and channels, never desks. The server keeps
  only people who can read the thread. The @ list never shows staff to
  athletes or guests, since staff post as the team.
- **Important**: staff can flag a post in Announcements. It emails everyone
  who keeps announcements on, right away (when activity emails are on).
- A desk thread is **waiting** (`waitingSince` on META) from the first
  athlete or guest message staff have not answered until a staff reply.

## Notifications

One ladder, quietest first:

1. **The badge** in the portal, for everything. The tab title and the
   installed app's icon show the unread count.
2. **A phone or browser notification** (web push), for what is addressed to
   the member.
3. **One summary email**, only for what is still unseen an hour later. At
   most daily while they stay away, never 10 PM to 8 AM in their zone.

Two switches in Settings turn on the outside channels: `activityEmails` and
`webPush`. **Both are off until testing ends.** With both off, nothing about
messages, postings or the schedule leaves the portal.

Each member picks a cadence per topic in Account: right away (push, plus the
summary if still unseen), daily summary, or off.

| Topic | Covers | Default |
|---|---|---|
| `direct` | desk replies, @mentions, posting decisions (staff: desk messages) | right away |
| `groups` | group chats | right away |
| `announcements` | Announcements | right away |
| `channels` | All athletes, campus and sport chats (never push) | off |
| `schedule` | Pick a time events (`poll` in the code), set times, new times, cancellations | right away |
| `postings` | new internal postings | daily |

How it flows:

- Handlers put a notice on `niltv-{stage}-portal-notify`. `portal-notify`
  (`handlers/portal/notify.ts`) decides per recipient: push now, count it
  toward their summary, or (rarely) email now. A notice that throws is tried
  three times in all, then lands in `niltv-{stage}-portal-notify-dlq`.
- Which email failures throw: the ones that are the only copy. That is Help,
  page change requests, welcome, invites, posting interest, and claim and
  submission emails to staff. A retry can repeat the email to an address that
  already got it. Emails to many people (important announcements, urgent
  schedule changes) log a failure and move on, so one bad address cannot
  resend to everyone.
- Help is only stored on the queue. If the notice cannot be queued, the Help
  form gets an error and the member is told to try again.
- A summary counts as sent only when SES accepts it. A refused summary stays
  due and the next sweep tries again an hour later.
- `portal-summary` (`handlers/portal/summary.ts`) runs every 15 minutes,
  one run at a time. It sends summaries that have come due and the staff
  desk alerts.
- Every timing rule is a pure function in `lib/portal/prefs.ts`, with tests.

Rules:

- Message notices wait a minute. Anyone who read the message or muted the
  thread is skipped. A mention still gets through a mute.
- "Seen" is an API request made while someone is at the tab: visible,
  focused, and a key, pointer, scroll or touch in the last 3 minutes. The
  web client marks those with `x-portal-attended: 1`
  (`PORTAL_ATTENDED_HEADER`); background polling sends none, so a portal
  left open on an empty desk does not count. `authorize` records it at most
  every 2 minutes. Seen in the last 3 minutes means no push. Opening the
  portal after activity arrived cancels the summary for it.
- Read markers move under the same rule (`portal/src/lib/attention.ts`):
  an open thread on an unattended screen keeps its messages unread.
- Summaries: first one an hour after the activity (8 AM for daily topics).
  Then at most every 3 hours for someone who keeps coming back, daily while
  they stay away, weekly after three ignored in a row, and none after seven
  until they come back. Content is worked out when it sends, so an answered
  poll never shows up. Message lines are counts, never message text.
- Push: one notification per thread (tag `conv-{id}`), replaced as messages
  arrive. Non-direct pushes are capped at 6 a day and held at night. Direct
  pushes may come at night. `previews` is off by default and then a push
  shows only who wrote; a member can turn message text on in Account.
  Payloads are encrypted for the browser.
- Push follows the person, not the browser. Sign out drops this browser's
  subscription and its device row. A session that ends on its own drops
  the browser side only. A browser that a second account subscribes is
  removed from the first account (`PORTAL#PUSH#{id} / OWNER`).
- Emails go out once per notice and address. The notifier claims a send
  record keyed by the SQS message id before each email, so a repeat
  delivery or a retried batch skips addresses that already have it. A
  refused send clears its record so the retry sends it. A record left
  `sending` by a run that died is taken over after 2 minutes (the queue
  waits 12 before a redelivery).
- Time zone: on first sign-in with none saved, the portal saves the
  browser's. Summaries and reminders use it; Account can change it.
- Right away by email: an announcement staff flag **important**, and an
  event cancelled or moved within 48 hours.
- Staff unread on desk threads: a desk thread counts only for staff who
  answer that desk (picked in Account; none picked means every desk the role
  answers) and only while the member is waiting (`waitingSince`). The first
  staff reply settles it for every staff member. A mention still counts.
  Those staff see a Waiting tag, and staff Home lists waiting threads,
  oldest first.
- Staff desks: athlete messages push the desk's staff. Email is a desk
  alert when a thread starts waiting (at most hourly), plus a 9 AM list of
  threads waiting more than a day. Both use the team zone and the desk
  addresses in Settings, else the desk's staff.
- Always on, whatever the switches say: approval-posting interest to the
  staff member who posted it, page change requests to Athlete support, Help
  to the support address (reply-to the sender), and the welcome and invite emails (their
  own switch).
- Unsubscribe: `notify.emails` (Account: Email me) stops every activity
  email for one member: summaries, important announcements and urgent
  schedule changes. Push is untouched. Those emails, and the welcome, carry
  `List-Unsubscribe` and `List-Unsubscribe-Post` headers pointing at
  `POST /v1/unsubscribe?u={sub}&t={token}`, the one route with no sign-in
  (Gmail and Apple Mail POST it from their own Unsubscribe button). The
  token is an HMAC of the sub with the `niltv-{stage}-portal-unsubscribe-key`
  secret (`lib/portal/unsubscribe.ts`). The footer link opens
  `/unsubscribe` in the portal, which asks first, so link scanners change
  nothing. Help, page requests, invites and staff email have no unsubscribe.
  Context `niltv:emailPostalAddress:{stage}` in `backend/cdk.json` adds a
  postal address line to the footer; unset, there is none.
- Reserved test domains (`.invalid`, `.test`, `.example`) are never emailed.
  A skipped test address counts as done, not as a failure.

### Web push setup

The web app is installable (`portal/public/manifest.webmanifest`,
`portal/public/sw.js`). On iPhone and iPad, push works only after the
member adds the portal to their Home Screen (iOS 16.4 and later). Installed,
the app keeps people signed in (localStorage); browser tabs still use
sessionStorage. The app asks for notification permission only after a tap,
never on first load.

Keys live in SSM: `/niltv/{stage}/portal-vapid-public` (String) and
`/niltv/{stage}/portal-vapid-private` (SecureString, readable by
`portal-notify` only). Create them once per stage:

```
cd backend
npx tsx scripts/portal-vapid.ts --stage dev
```

Then turn on `webPush` in Settings. Subscriptions are accepted only for the
browser push services (`isPushServiceUrl` in the contract), so the notifier
never calls any other host. Rotating keys (`--rotate`) makes every browser
subscribe again.

## Run it

```
npm run test --workspace @niltv/backend        # includes the portal tests
npm run dev -w @niltv/portal                   # http://localhost:5190
```

The web app needs `portal/.env.local` (see `portal/.env.example`): the
stage's `PortalApiUrl` output, the pool id and the website client id.
`http://localhost:5190` is an allowed origin on dev.

## Deploy

```
cd backend
npx cdk diff   -c stage=dev niltv-dev-portal --exclusively
npx cdk deploy -c stage=dev niltv-dev-portal --exclusively
```

The stack only imports values the foundation stack already exports (table,
pool, website and test clients), so it deploys on its own. Context keys:
`niltv:portalUrl:{stage}`, `niltv:dashboardApiUrl:{stage}`,
`niltv:portalOrigins:{stage}` (extra CORS origins, comma separated) and
`niltv:portalRosterSync:{stage}` (`on` schedules the onboarding sync outside
prod; on dev, add athletes by hand in Team & access). Invoke
`niltv-{stage}-portal-roster-sync` with `{"dryRun": true}` to count what it
would create or update without writing anything. The response also lists
who has no account yet, by application id and name, to compare with the
dashboard. Those names are never logged.

The web app deploys with `python portal/scripts/deploy.py --stage dev`.
Prod (`--stage prod --confirm-prod`) refuses a dirty tree and any HEAD that
is not on `origin/main`. Each build carries `/version.json` with the commit,
branch, build time and stage, so `curl https://portal.niltv.com/version.json`
shows what is live. Response headers (CSP, HSTS, framing, caching) live in
`portal/customHttp.yml`. Amplify keeps them at app level, so dev and prod
share them. Only a prod deploy from main sets them. A dev deploy leaves them
alone and warns when the file differs from what is live. Change headers in
that file only. The prod runbook is kept with the team's
internal docs.

## Alarms, logs and redrive

Every alarm pages `niltv-{stage}-alerts`, the topic the api stack owns.

| Alarm | Fires when |
|---|---|
| `niltv-{stage}-portal-api-5xx` | The portal API served a 5xx in 5 minutes. The router turns a thrown route into a 500, so this is the only signal for API handlers. |
| `niltv-{stage}-portal-notify-errors`, `-portal-summary-errors`, `-portal-roster-sync-errors` | That function threw in 5 minutes. |
| `niltv-{stage}-portal-notify-dlq` | At least one notice sits in the dead-letter queue. It stays in ALARM, without paging again, until the queue is redriven or purged. It sends an OK notice then, and can page again. |
| `niltv-{stage}-portal-notify-dlq-new` | A new notice used up its 3 tries and reached the dead-letter queue in the last 5 minutes. Pages for each new dead letter, even while the queue is already in ALARM. Reading the DLQ with `receive-message` can trip it when the messages reappear. |
| `niltv-{stage}-portal-notify-queue-age` | The oldest notice has waited 15 minutes. The notifier is stuck. |
| `niltv-{stage}-portal-swallowed-errors` | A path that logs and carries on failed: `email failed`, `push failed`, `one recipient failed`, `one summary failed`, `desk alert failed`, `enqueue failed`, `not queued`, `not cleared`, `limit check failed`, `limit refund failed`, `abort failed`, `mention markers failed`, `read marker failed`, `last-seen write failed`, `audit line failed`, `send record failed`, `application failed`, `unreadable`. The list is `SWALLOWED_TERMS` in `backend/lib/portal-stack.ts`. A test fails when a portal `console.error` or `console.warn` matches none of them. |
| `niltv-prod-ses-bounce-rate`, `niltv-prod-ses-complaint-rate` | SES reputation reached 4% bounces or 0.08% complaints. AWS reviews the account at 5% and 0.1%. Prod only, because dev and prod share the account. |

Logs:

- API access log: `/aws/apigateway/niltv-{stage}-portal-access`, one JSON
  line per request with request id, time, route, path, status, source IP and
  the caller's Cognito sub. No headers and no bodies. Kept one month.
- Audit lines: every member, invite, settings, hide, group, posting and
  ask decision write logs one line with `"audit":"portal"`, the actor's sub,
  the action, the target and the fields that changed. Contact details,
  payment state, desk addresses and long text show only as `"<changed>"`.
  The line is written after the write succeeds. Find them in Logs
  Insights over the portal log groups with
  `filter audit = "portal" | sort @timestamp desc`.

Redrive the notify dead-letter queue (messages stay 14 days). Fix the cause
first, or the notices fail again and return to the DLQ. The
`portal-notify-dlq` alarm only resets once the DLQ is empty, so redrive or
purge it after every incident. A DLQ left full keeps that alarm in ALARM, and
only `portal-notify-dlq-new` pages for later dead letters.

```
STAGE=prod
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
DLQ_URL=$(aws sqs get-queue-url --queue-name niltv-$STAGE-portal-notify-dlq --query QueueUrl --output text)

# Look without removing (they reappear after 30 seconds)
aws sqs receive-message --queue-url "$DLQ_URL" --max-number-of-messages 10 --visibility-timeout 30

# Move them all back to the notify queue
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:us-east-1:$ACCOUNT:niltv-$STAGE-portal-notify-dlq \
  --destination-arn arn:aws:sqs:us-east-1:$ACCOUNT:niltv-$STAGE-portal-notify
aws sqs list-message-move-tasks --source-arn arn:aws:sqs:us-east-1:$ACCOUNT:niltv-$STAGE-portal-notify-dlq

# Or drop them all, once no one needs them
aws sqs purge-queue --queue-url "$DLQ_URL"
```

Bounce and complaint events: the `niltv-transactional` configuration set
sends them to the SNS topic `niltv-ses-events`. That topic was made by hand
and no stack owns it, so nothing in this repo subscribes to it. Subscribe a
team inbox once, then confirm from the email:

```
aws sns subscribe --topic-arn arn:aws:sns:us-east-1:$ACCOUNT:niltv-ses-events \
  --protocol email --notification-endpoint <team inbox>
aws sns list-subscriptions-by-topic --topic-arn arn:aws:sns:us-east-1:$ACCOUNT:niltv-ses-events
```

Each event arrives as one JSON email. Check that an address is not
suppressed with `aws sesv2 get-suppressed-destination --email-address <address>`
and clear it with `aws sesv2 delete-suppressed-destination --email-address <address>`
once the cause is fixed.

## Pick a time

Two or more times make a Pick a time event (`poll` in the code). Invitees tick every
time that works or say none work, and a saved answer with nothing ticked counts as an
answer. Staff see the picks, who said none work, who has not answered, and can send a
reminder once a day while notifications are on. Locking a time marks everyone who picked
it as going, and they can change that. Reopen takes the set time off, clears replies and
keeps picks. Adding a time asks everyone again with their picks kept. Once every time has
passed the event leaves members' screens, and staff find it under Times passed.

## Content Hub

Staff post an ask with a format, a description, a target (every athlete, one
campus or one sport) and an optional approval step. Asks have no spots and stay
open until staff close them. Nothing on an ask is paid.

| Claim status | Label | Next |
|---|---|---|
| `requested` | Needs approval | staff approve or decline |
| `claimed` | Claimed | the athlete uploads and sends, or gives it back |
| `submitted` | In review | staff accept or send back; files are locked |
| `changes` | Needs changes | the athlete sends again, with the staff note on the card |
| `delivered` | Delivered | final |
| `declined` | Not approved | staff can still approve it |

Rows live in one partition: `ASK#{id}` holds `META`, `CLAIM#{sub}` and
`FILE#{sub}#{fileId}`. Moves are conditional on the current status, so two
people acting at once get a 409, not a lost update.

Files go to their own bucket, `niltv-{stage}-portal-submissions-{account}`, under
`submissions/`. Nothing there reaches the transcoder or the public site. Video,
audio and photos only, 2 GB per file, 10 files per claim. Browsers upload
16 MB parts with short-lived links, and the API checks the bucket's own part
list before a file counts as landed. Picking the same file again carries on
from the parts that arrived. Unfinished uploads clear after 7 days, and one
athlete can hold at most 20 on one ask before the API refuses a new one.

Deleting an account (DELETE /v1/me, `handlers/delete-me.ts`) also deletes the
member's claims, file rows and files on every ask (`lib/portal/hub-purge.ts`).
It walks every ask, so it costs one listing, query and claim delete per ask.

Ask descriptions are GitHub-style Markdown (`portal/src/ui/Markdown.tsx`). Raw HTML
never renders. Staff can upload, paste or drop an image: it lands under
`submissions/ask-images/`, the text stores `portal-image:{id}`, and the API returns
short-lived links in `images`, so the bucket stays private.

## Availability

The week is 30-minute rows from 6 AM to midnight (`DAY_TIMES`), slots like
`thu-1730`, in each member's own time zone. `upgradeSlots` reads rows saved in the
older four-block shape.

## Test accounts on dev

One account per role, with sample content, for people testing by hand:

```
cd backend
PORTAL_API_URL=<PortalApiUrl output> npx tsx scripts/portal-test-accounts.ts --support-email someone@niltv.com
```

It is safe to run again, and it prints the sign-ins. `--rotate` issues new
passwords and `--remove` deletes everything it made. Passwords live in SSM at
`/niltv/dev/portal-test-accounts`, never in the repo. The addresses are on
`@niltv.invalid`, so nothing is emailed to them and Forgot password cannot work.
`--support-email` keeps the Help form pointed at a mailbox that exists, because a
bounce would suppress that address for the whole AWS account.

## Test a deployed stage

```
cd backend
PORTAL_API_URL=<PortalApiUrl output> npx tsx scripts/portal-smoke.ts
```

Dev only. It signs up throwaway accounts on `@niltv.invalid`, walks every
surface and access rule, then deletes everything it made.
