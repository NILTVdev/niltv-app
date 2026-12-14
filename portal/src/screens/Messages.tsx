/**
 * Messages: groups (channels and made groups together) and desk threads on
 * the left, the open thread on the right, filling the window. New message,
 * New group and Edit group open in the right pane. On phones the list and the
 * thread swap. The inbox polls
 * every 20 s while the tab is visible; the open thread every 5 s. An "@"
 * next to the count means an unread message mentions you.
 */
import { type ChannelScope, type ConversationSummary, DESK_LABELS, type Desk, desksFor, isStaffRole } from "@niltv/types";
import { Fragment, useState } from "react";
import { errorText } from "../api";
import { plural, ROLE_LABELS } from "../lib/format";
import { hasFailed, useOutboxVersion } from "../lib/outbox";
import { go, pathFor } from "../lib/router";
import type { ScreenProps } from "../Portal";
import { useInbox, useOpenDesk } from "../queries";
import { Avatar, ErrorNote, Loading } from "../ui/bits";
import { Link } from "../ui/Link";
import { useMe } from "../ui/me";
import { GroupForm } from "./messages/GroupForm";
import { NewDeskMessage } from "./messages/NewDeskMessage";
import { Thread } from "./messages/Thread";

const SCOPE_ORDER: Record<ChannelScope["type"], number> = { announcements: 0, everyone: 1, campus: 2, sport: 3 };

function channelSort(a: ConversationSummary, b: ConversationSummary): number {
  const sa = a.scope ? SCOPE_ORDER[a.scope.type] : 9;
  const sb = b.scope ? SCOPE_ORDER[b.scope.type] : 9;
  return sa - sb || a.title.localeCompare(b.title);
}

type Panel = { kind: "new-message" } | { kind: "new-group" } | { kind: "edit-group"; id: string } | null;

export function Messages({ id }: ScreenProps) {
  const { member, can } = useMe();
  const staff = isStaffRole(member.role);
  const inbox = useInbox(true);
  // Threads with a failed send say so in the list.
  useOutboxVersion();
  const openDesk = useOpenDesk();
  const [panel, setPanel] = useState<Panel>(null);

  const all = inbox.data ?? [];
  // One Groups list: the scoped channels first in their fixed order, then made groups by name.
  const groups = [
    ...all.filter((c) => c.kind === "channel").sort(channelSort),
    ...all.filter((c) => c.kind === "group").sort((a, b) => a.title.localeCompare(b.title)),
  ];
  const desks = all
    .filter((c) => c.kind === "desk")
    .sort((a, b) => (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""));
  const current = id ? all.find((c) => c.id === id) : undefined;

  // Athletes and guests: every desk they may write to. An existing thread
  // opens directly; otherwise POST /v1/desks creates it.
  const deskThread = new Map(desks.map((d) => [d.desk, d.id]));
  const startable: Desk[] = staff ? [] : desksFor(member.role);
  const messageDesk = (d: Desk) => {
    const existing = deskThread.get(d);
    if (existing) go("messages", existing);
    else openDesk.mutate({ desk: d });
  };

  // Picking a conversation closes a New message or group form in the right pane.
  const [panelFor, setPanelFor] = useState(id);
  if (panelFor !== id) {
    setPanelFor(id);
    setPanel(null);
  }

  const item = (c: ConversationSummary) => {
    const unread = c.unread > 0 && !c.muted;
    // Groups show the title alone; desk threads show who they are with.
    const icon =
      c.kind !== "desk" ? null : staff && c.person ? (
        <Avatar name={c.person.name} role={c.person.role} />
      ) : (
        <Avatar name="NT" team />
      );
    const line =
      c.lastPreview ??
      (c.kind === "channel"
        ? plural(c.memberCount, "member")
        : c.kind === "group"
          ? `${plural(c.memberCount, "person", "people")} plus staff`
          : staff && c.person && c.desk
            ? `${ROLE_LABELS[c.person.role]} to ${DESK_LABELS[c.desk]}`
            : "NIL TV staff");
    return (
      <Link
        key={c.id}
        to={pathFor("messages", c.id)}
        className={`thread${unread ? " unread" : ""}`}
        aria-current={c.id === id ? "true" : undefined}
      >
        {icon}
        <span className="txt">
          <span className="nm">{c.title}</span>
          <span className="sub">
            {staff && c.kind === "desk" && c.desk ? `${DESK_LABELS[c.desk]} · ` : ""}
            {line}
          </span>
        </span>
        {c.waitingSince ? <span className="waiting">Waiting</span> : null}
        {c.muted ? <span className="muteicon">Muted</span> : null}
        {hasFailed(c.id) ? <span className="muteicon">Not sent</span> : null}
        {c.mentioned ? (
          <span className="at" title="Mentions you">
            <span aria-hidden="true">@</span>
            <span className="sr-only">Mentions you,</span>
          </span>
        ) : null}
        {unread ? (
          <span className="dot">
            {c.unread > 99 ? "99+" : c.unread}
            <span className="sr-only"> unread</span>
          </span>
        ) : null}
      </Link>
    );
  };

  const canMessage = can("answerDesks");
  const canGroup = can("manageGroups");
  const showGroups = groups.length > 0 || canMessage || canGroup;

  return (
    <>
      <ErrorNote error={inbox.error} onRetry={() => void inbox.refetch()} />
      <div className={`chat${id || panel ? " show-convo" : ""}`}>
        <nav className="threads" aria-label="Conversations">
          <div className="threads-head">
            <h1>Messages</h1>
          </div>
          {inbox.isPending ? <Loading what="Loading conversations" /> : null}
          {showGroups ? <h2 className="grp">Groups</h2> : null}
          {canMessage || canGroup ? (
            <div className="grp-actions">
              {canMessage ? (
                <button type="button" className="btn sm" onClick={() => setPanel({ kind: "new-message" })}>
                  New message
                </button>
              ) : null}
              {canGroup ? (
                <button type="button" className="btn ghost sm" onClick={() => setPanel({ kind: "new-group" })}>
                  New group
                </button>
              ) : null}
            </div>
          ) : null}
          {groups.map(item)}
          {desks.length ? (
            <Fragment>
              <h2 className="grp">Desks</h2>
              {desks.map(item)}
            </Fragment>
          ) : null}
          {startable.length ? (
            <div className="deskstart">
              <span className="lbl">Message a desk</span>
              {startable.map((d) => (
                <button
                  key={d}
                  type="button"
                  className="btn ghost sm"
                  disabled={openDesk.isPending}
                  onClick={() => messageDesk(d)}
                >
                  {DESK_LABELS[d]}
                </button>
              ))}
              {openDesk.error ? (
                <span className="err" role="alert">
                  {errorText(openDesk.error)}
                </span>
              ) : null}
            </div>
          ) : null}
          {!inbox.isPending && all.length === 0 && startable.length === 0 ? (
            <p className="muted" style={{ padding: "8px 10px" }}>
              No conversations yet.
            </p>
          ) : null}
        </nav>
        <section className="convo" aria-label="Conversation">
          {panel ? (
            <div className="convo-panel">
              {panel.kind === "new-message" ? <NewDeskMessage onDone={() => setPanel(null)} /> : null}
              {panel.kind === "new-group" ? <GroupForm onDone={() => setPanel(null)} /> : null}
              {panel.kind === "edit-group" ? (
                <GroupForm key={panel.id} editId={panel.id} onDone={() => setPanel(null)} />
              ) : null}
            </div>
          ) : id ? (
            <Thread key={id} convId={id} summary={current} onEditGroup={(groupId) => setPanel({ kind: "edit-group", id: groupId })} />
          ) : (
            <div className="convo-empty">Pick a conversation.</div>
          )}
        </section>
      </div>
    </>
  );
}
