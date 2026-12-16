/**
 * Applicants on Athletes: every niltv.com athlete application still in play,
 * with a checklist of what each one is missing. Onboarding itself (review,
 * agreement, Stripe) stays in the dashboard. An admin can email the
 * create-account invite to anyone approved, one at a time or several at once,
 * also before the agreement or Stripe is done: they join with full access and
 * Home asks them to finish. Once every step is done an admin approves anyone
 * still waiting here.
 */
import type { PortalApplicant } from "@niltv/types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api, errorText } from "../../api";
import {
  type Standing,
  STANDING_LABEL,
  applicantSteps,
  canInvite,
  inviteSummary,
  nextStep,
  standing,
} from "../../lib/applicants";
import { campusName, plural, type Tone } from "../../lib/format";
import { formatShortDate } from "../../lib/time";
import { patchMember, qk, useApplicants } from "../../queries";
import { Empty, ErrorNote, Loading, Pill } from "../../ui/bits";
import { useMe } from "../../ui/me";
import { useToast } from "../../ui/Toast";

type Filter = Standing | "" | "waiting";

const TONE: Record<Standing, Tone> = {
  ready: "warn",
  syncing: "info",
  account: "bad",
  onboarding: "neutral",
  active: "ok",
  disabled: "neutral",
};

/** Send create-account invites; the toast says what happened to each. */
function useInvite() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (ids: readonly number[]) => api.inviteApplicants(ids),
    onSuccess: (results) => toast(inviteSummary(results)),
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.applicants }),
  });
}

export function Applicants({ admin }: { admin: boolean }) {
  const applicants = useApplicants();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("waiting");
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const invite = useInvite();

  const rows = useMemo(() => (applicants.data ?? []).map((a) => ({ a, s: standing(a) })), [applicants.data]);
  const ready = rows.filter((r) => r.s === "ready").length;
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return rows
      .filter(({ s }) => !filter || (filter === "waiting" ? s !== "active" && s !== "disabled" : s === filter))
      .filter(({ a }) => !needle || `${a.name} ${a.email} ${a.school ?? ""}`.toLowerCase().includes(needle))
      .sort((x, y) => order(x.s) - order(y.s) || x.a.name.localeCompare(y.a.name));
  }, [rows, q, filter]);

  // Only what is on screen and still invitable counts, so a filter change never sends to hidden rows.
  const pickable = admin ? shown.filter(({ a }) => canInvite(a)).map(({ a }) => a.applicationId) : [];
  const chosen = pickable.filter((id) => picked.has(id));
  const allPicked = pickable.length > 0 && chosen.length === pickable.length;
  const toggle = (id: number, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const sendChosen = () =>
    invite.mutate(chosen, {
      onSuccess: () => setPicked(new Set()),
    });

  return (
    <>
      {ready > 0 ? (
        <div className="callout" role="status">
          <span>
            <b>{plural(ready, "athlete")}</b> {ready === 1 ? "is" : "are"} waiting for approval.
            {admin ? "" : " An admin approves them."}
          </span>
          <button type="button" className="btn sm" onClick={() => setFilter("ready")}>
            Show them
          </button>
        </div>
      ) : null}
      <div className="two" role="search" aria-label="Filter applicants">
        <div className="field">
          <label htmlFor="ap-q">Search</label>
          <input id="ap-q" type="search" value={q} placeholder="Name, email or school" onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="ap-filter">Show</label>
          <select id="ap-filter" value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
            <option value="waiting">Not in the portal yet</option>
            <option value="ready">{STANDING_LABEL.ready}</option>
            <option value="account">{STANDING_LABEL.account}</option>
            <option value="onboarding">{STANDING_LABEL.onboarding}</option>
            <option value="active">{STANDING_LABEL.active}</option>
            <option value="">Everyone</option>
          </select>
        </div>
      </div>
      {applicants.isPending ? <Loading what="Loading applications" /> : null}
      <ErrorNote error={applicants.error} onRetry={() => void applicants.refetch()} />
      {applicants.data ? (
        <p className="meta" role="status">
          Showing {shown.length} of {plural(rows.length, "application")}. Review, the agreement and Stripe happen in the
          dashboard; this list follows it.
        </p>
      ) : null}
      {pickable.length > 0 ? (
        <div className="row" style={{ gap: 12 }}>
          <label className="pickall">
            <input
              type="checkbox"
              checked={allPicked}
              onChange={(e) => setPicked(e.target.checked ? new Set(pickable) : new Set())}
            />
            Select all who can be invited ({pickable.length})
          </label>
          <button
            type="button"
            className="btn sm"
            disabled={chosen.length === 0 || invite.isPending}
            onClick={sendChosen}
          >
            {invite.isPending ? "Sending…" : chosen.length ? `Invite selected (${chosen.length})` : "Invite selected"}
          </button>
          <span className="meta">
            {chosen.length ? `${plural(chosen.length, "athlete")} selected.` : "Tick athletes to invite several at once."}
          </span>
        </div>
      ) : null}
      {invite.error ? (
        <p className="err" role="alert">
          {errorText(invite.error)}
        </p>
      ) : null}
      {applicants.data && shown.length === 0 ? <Empty>No applicants match.</Empty> : null}
      {shown.length ? (
        <div className="tablewrap">
          <table className="roster applicants">
            <thead>
              <tr>
                {admin ? (
                  <th scope="col" className="pickcol">
                    <span className="sr-only">Select</span>
                  </th>
                ) : null}
                <th scope="col">Athlete</th>
                <th scope="col">Campus</th>
                <th scope="col">Steps</th>
                <th scope="col">Where they are</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map(({ a, s }) => (
                <ApplicantRow
                  key={a.applicationId}
                  a={a}
                  s={s}
                  admin={admin}
                  picked={picked.has(a.applicationId)}
                  onPick={(on) => toggle(a.applicationId, on)}
                  sending={invite.isPending}
                  onInvite={() => invite.mutate([a.applicationId])}
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="hint">
        Athletes sign in with their niltv.com account.
        {admin
          ? " Invite emails a link to create one with the email on the application, at most once a day each. Anyone approved can be invited, also before the agreement or Stripe is done: they get full access and Home reminds them to finish."
          : " An admin can invite anyone approved to create an account."}
      </p>
    </>
  );
}

const ORDER: Standing[] = ["ready", "syncing", "account", "onboarding", "active", "disabled"];
const order = (s: Standing): number => ORDER.indexOf(s);

function ApplicantRow({
  a,
  s,
  admin,
  picked,
  onPick,
  sending,
  onInvite,
}: {
  a: PortalApplicant;
  s: Standing;
  admin: boolean;
  picked: boolean;
  onPick: (on: boolean) => void;
  sending: boolean;
  onInvite: () => void;
}) {
  const { zone } = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const approve = useMutation({
    mutationFn: () => api.updateMember(a.memberSub!, { status: "active" }),
    onSuccess: (next) => {
      patchMember(qc, next);
      void qc.invalidateQueries({ queryKey: qk.members });
      void qc.invalidateQueries({ queryKey: qk.applicants });
      toast(`${next.name} has portal access.`);
    },
  });
  const steps = applicantSteps(a);
  const where = s === "onboarding" ? nextStep(a) : s === "syncing" ? "Joins this list as ready within 30 minutes" : "";
  const invitable = admin && canInvite(a);
  const invited = a.inviteSentAt
    ? `Invited ${formatShortDate(a.inviteSentAt, zone)}`
    : a.invitedAt
      ? "Invite on its way"
      : "";

  return (
    <tr>
      {admin ? (
        <td className="pickcol">
          {invitable ? (
            <label className="pickbox">
              <input
                type="checkbox"
                aria-label={`Select ${a.name}`}
                checked={picked}
                onChange={(e) => onPick(e.target.checked)}
              />
            </label>
          ) : null}
        </td>
      ) : null}
      <td>
        <div className="t">{a.name}</div>
        <div className="c">
          {a.email}
          {a.appliedAt ? ` · applied ${formatShortDate(a.appliedAt, zone)}` : ""}
        </div>
      </td>
      <td data-label="Campus">
        <div>
          {campusName(a.campus) || a.school || <span className="muted">None</span>}
          {a.sport ? <div className="c">{a.sport}</div> : null}
        </div>
      </td>
      <td data-label="Steps">
        <ul className="steps" aria-label={`Steps for ${a.name}`}>
          {steps.map((step) => (
            <li key={step.key} className={step.state}>
              <span aria-hidden="true">{step.state === "done" ? "✓" : step.state === "skipped" ? "–" : "○"}</span>
              {step.label}
              <span className="sr-only">: {step.state === "done" ? "done" : step.state === "skipped" ? "not needed" : "not yet"}</span>
            </li>
          ))}
        </ul>
      </td>
      <td data-label="Where they are">
        <div>
          <Pill tone={TONE[s]}>{STANDING_LABEL[s]}</Pill>
          {where ? <div className="c">{where}</div> : null}
          {invited && !a.memberSub ? <div className="c">{invited}</div> : null}
        </div>
      </td>
      <td>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          {s === "ready" && admin ? (
            <button
              type="button"
              className="btn sm"
              disabled={approve.isPending}
              aria-label={`Approve ${a.name} for the portal`}
              onClick={() => approve.mutate()}
            >
              {approve.isPending ? "Approving…" : "Approve"}
            </button>
          ) : null}
          {invitable ? (
            <button
              type="button"
              className="btn sm ghost"
              disabled={sending}
              aria-label={`${a.invitedAt ? "Invite again" : "Invite"} ${a.name} to create an account`}
              onClick={onInvite}
            >
              {a.invitedAt ? "Invite again" : "Invite"}
            </button>
          ) : null}
        </div>
        {approve.error ? (
          <p className="err" role="alert" style={{ marginTop: 6 }}>
            {errorText(approve.error)}
          </p>
        ) : null}
      </td>
    </tr>
  );
}
