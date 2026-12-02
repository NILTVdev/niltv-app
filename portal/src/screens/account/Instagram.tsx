/**
 * Instagram connect.
 *
 * InstagramPanel (Account, athletes): connect an Instagram professional
 * account through Meta, see which accounts are shared, disconnect. Hidden
 * unless the Instagram switch in Settings lets this athlete in, or they are
 * already connected. Meta sends the browser back to /account?code=&state=;
 * the panel trades those once and clears them from the address bar.
 *
 * InstagramConnections (Settings, staff and admins): who connected and how
 * their last daily read went. Counts only.
 */
import type { InstagramConnection, InstagramPullSummary } from "@niltv/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, errorText } from "../../api";
import { formatShortDate } from "../../lib/time";
import { navigate } from "../../lib/router";
import { qk } from "../../queries";
import { ErrorNote, Loading, PRIVACY_URL } from "../../ui/bits";
import { useMe } from "../../ui/me";
import { useToast } from "../../ui/Toast";

/** The login result Meta put on the address, read once per page load. */
function readReturn(): { code?: string; state?: string; error?: string } | undefined {
  const q = new URLSearchParams(window.location.search);
  const code = q.get("code") ?? undefined;
  const state = q.get("state") ?? undefined;
  const error = q.get("error") ?? q.get("error_reason") ?? undefined;
  return code || error ? { code, state, error } : undefined;
}

const handled = new Set<string>();

export function InstagramPanel() {
  const { zone } = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const status = useQuery({ queryKey: qk.instagram, queryFn: api.instagram });
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  const start = useMutation({
    mutationFn: api.startInstagram,
    onSuccess: ({ url }) => window.location.assign(url),
    onError: (err) => setError(errorText(err)),
  });
  const complete = useMutation({
    mutationFn: api.completeInstagram,
    onSuccess: (res) => {
      qc.setQueryData(qk.instagram, res);
      toast("Instagram is connected.");
    },
    onError: (err) => setError(errorText(err)),
  });
  const disconnect = useMutation({
    mutationFn: api.disconnectInstagram,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.instagram });
      toast("Instagram is disconnected. We deleted what we kept from it.");
    },
    onError: (err) => setError(errorText(err)),
  });

  // Coming back from Meta: trade the code once, then clean the address.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const back = readReturn();
    if (!back) return;
    navigate("/account", { replace: true });
    if (back.error || !back.code || !back.state) {
      setError("Instagram did not connect. You can try again.");
      return;
    }
    if (handled.has(back.state)) return;
    handled.add(back.state);
    complete.mutate({ code: back.code, state: back.state });
    // Runs once per page load: the return from Meta is read a single time.
  }, []);

  if (status.isPending) return null;
  if (status.error) return <ErrorNote error={status.error} onRetry={() => void status.refetch()} />;
  const { available, connection } = status.data;
  if (!available && !connection && !error) return null;

  return (
    <section className="panel stack" aria-labelledby="acct-ig-h">
      <h3 id="acct-ig-h">Instagram</h3>
      {complete.isPending ? <Loading what="Connecting Instagram" /> : null}
      {connection ? (
        <Connected connection={connection} zone={zone} />
      ) : (
        <>
          <p className="note">
            Connect your Instagram so we can read your post stats directly: views, reach, saves and shares. You stay in
            control and can disconnect at any time.
          </p>
          <p className="hint">
            You need a Creator or Business account. Switch in the Instagram app under Settings, then Account type and
            tools. We read stats only. We never post, comment or message for you. See the{" "}
            <a href={PRIVACY_URL} target="_blank" rel="noreferrer">
              privacy policy
            </a>
            .
          </p>
        </>
      )}
      {error ? (
        <p className="err" role="alert">
          {error}
        </p>
      ) : null}
      <div className="row">
        {available ? (
          <button
            type="button"
            className={connection ? "btn ghost sm" : "btn"}
            disabled={start.isPending || complete.isPending}
            onClick={() => {
              setError(null);
              start.mutate();
            }}
          >
            {start.isPending ? "Opening Instagram…" : connection ? "Connect again" : "Connect Instagram"}
          </button>
        ) : null}
        {connection ? (
          <button
            type="button"
            className="btn ghost sm"
            disabled={disconnect.isPending}
            onClick={() => {
              setError(null);
              disconnect.mutate();
            }}
          >
            {disconnect.isPending ? "Disconnecting…" : "Disconnect"}
          </button>
        ) : null}
      </div>
      {connection ? (
        <p className="hint">
          Disconnect deletes the access and the stats we kept. To remove NIL TV on Instagram&apos;s side too, open Meta
          Business Settings, then Connected apps.
        </p>
      ) : null}
    </section>
  );
}

function Connected({ connection, zone }: { connection: InstagramConnection; zone: string }) {
  const names = connection.accounts.map((a) => (a.username ? `@${a.username}` : a.id)).join(", ");
  if (connection.status === "revoked") {
    return (
      <p className="warnmsg" role="status">
        Instagram stopped sharing {names} with us. Connect again to keep your stats up to date.
      </p>
    );
  }
  return (
    <p className="note">
      Connected: {names}. Since {formatShortDate(connection.connectedAt, zone)}.
      {connection.lastPullAt ? ` Last read ${formatShortDate(connection.lastPullAt, zone)}.` : " First read happens overnight."}
    </p>
  );
}

const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "n/a");

function summaryLine(s: InstagramPullSummary): string {
  if (s.errorCode !== undefined) return `Meta error ${s.errorCode}`;
  const parts = [
    s.followers !== undefined ? `${s.followers.toLocaleString()} followers` : undefined,
    `${s.mediaRead} posts read`,
    `likes visible ${pct(s.likesVisible, s.mediaRead)}`,
    `video files ${s.videosWithFile}/${s.videos}`,
    `insights ${s.insightsOk}/${s.insightsTried}`,
    s.audioTypeFilled === null ? "audio type refused" : `audio type on ${s.audioTypeFilled}`,
  ];
  return parts.filter(Boolean).join(" · ");
}

/** Staff: every connection and its last read. */
export function InstagramConnections() {
  const { zone } = useMe();
  const list = useQuery({ queryKey: qk.instagramConnections, queryFn: api.instagramConnections, select: (r) => r.connections });
  if (list.isPending) return <Loading what="Loading Instagram connections" />;
  if (list.error) return <ErrorNote error={list.error} onRetry={() => void list.refetch()} />;
  if (list.data.length === 0) return <span className="hint">No athlete has connected Instagram yet.</span>;
  return (
    <ul className="devices" aria-label="Instagram connections">
      {list.data.map((c) => (
        <li key={c.sub}>
          <span>
            <span className="t">{c.name}</span>{" "}
            <span className="muted">
              {c.accounts.map((a) => (a.username ? `@${a.username}` : a.id)).join(", ")}
              {c.status === "revoked" ? " (Instagram stopped sharing, needs to connect again)" : ""}
            </span>
            <br />
            <span className="meta">
              Connected {formatShortDate(c.connectedAt, zone)}
              {c.lastPullAt ? `, last read ${formatShortDate(c.lastPullAt, zone)}` : ", not read yet"}
            </span>
            {(c.lastPull ?? []).map((s) => (
              <span key={s.accountId} className="meta" style={{ display: "block" }}>
                {s.username ? `@${s.username}: ` : ""}
                {summaryLine(s)}
              </span>
            ))}
          </span>
        </li>
      ))}
    </ul>
  );
}
