/**
 * Setup check → session → portal membership (GET /v1/me) → the portal.
 * A 403 NOT_MEMBER at any point shows the no-access screen. A session that
 * really ended signs out and sign-in says so; a plain Sign out says nothing.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { SESSION_ENDED, api, isApiError, onUnauthorized } from "./api";
import { restoreSession, signOut } from "./auth";
import { missingConfig } from "./config";
import { clearOutbox } from "./lib/outbox";
import { inviteFromUrl } from "./lib/signup";
import { browserZone } from "./lib/time";
import { Portal } from "./Portal";
import { ME_POLL_MS, qk } from "./queries";
import { NoAccess } from "./screens/NoAccess";
import { SignIn } from "./screens/SignIn";
import { Unsubscribe } from "./screens/Unsubscribe";
import { ErrorNote } from "./ui/bits";
import { MeProvider } from "./ui/me";
import { dropThisBrowserPush } from "./ui/usePush";

export function App() {
  const missing = missingConfig();
  if (missing.length > 0) return <SetupScreen missing={missing} />;
  // The email footer link works without a sign-in.
  if (window.location.pathname.replace(/\/+$/, "") === "/unsubscribe") return <Unsubscribe />;
  return <AuthGate />;
}

/** Shown when the env is incomplete. No request is ever fired. */
function SetupScreen({ missing }: { missing: string[] }) {
  useEffect(() => {
    document.title = "Setup needed | NIL TV Portal";
  }, []);
  return (
    <div className="centered">
      <div className="auth">
        <h1>Setup needed</h1>
        <div className="panel">
          <p>This build of the portal is missing its configuration.</p>
          <p>
            Create <code>portal/.env.local</code> from <code>portal/.env.example</code> and set:
          </p>
          <ul>
            {missing.map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
          <p className="note">
            Then restart the dev server: <code>npm run dev -w @niltv/portal</code>
          </p>
        </div>
      </div>
    </div>
  );
}

function Splash({ text = "Loading" }: { text?: string }) {
  return (
    <div className="centered">
      <p className="loading" role="status">
        {text}…
      </p>
    </div>
  );
}

function AuthGate() {
  /** undefined = restoring the saved session, null = signed out */
  const [email, setEmail] = useState<string | null | undefined>(undefined);
  /** The session ended on its own (not a Sign out), so sign-in explains why. */
  const [ended, setEnded] = useState(false);
  const qc = useQueryClient();

  const signOutNow = useCallback(async () => {
    // While the token is still good, so the device row goes too.
    await dropThisBrowserPush({ tellServer: true });
    signOut();
    clearOutbox();
    qc.clear();
    setEnded(false);
    setEmail(null);
  }, [qc]);

  const sessionEnded = useCallback(() => {
    void dropThisBrowserPush({ tellServer: false });
    signOut();
    clearOutbox();
    qc.clear();
    setEnded(true);
    setEmail(null);
  }, [qc]);

  useEffect(() => {
    onUnauthorized(sessionEnded);
    return () => onUnauthorized(undefined);
  }, [sessionEnded]);

  useEffect(() => {
    void restoreSession().then((restored) => {
      if (restored.ended) return sessionEnded();
      // An invite link is for one address. Signed in as someone else, the
      // saved session goes so the invite's Create account form can show.
      const invite = inviteFromUrl(window.location.pathname, window.location.search);
      if (restored.email && invite.create) {
        if (restored.email.trim().toLowerCase() !== invite.email) return void signOutNow();
        window.history.replaceState(null, "", "/");
      }
      setEmail(restored.email);
    });
  }, [sessionEnded, signOutNow]);

  const signedIn = useCallback((next: string) => {
    setEnded(false);
    setEmail(next);
  }, []);

  if (email === undefined) return <Splash />;
  if (email === null) return <SignIn onSignedIn={signedIn} notice={ended ? SESSION_ENDED : undefined} />;
  return <MemberGate email={email} signOut={() => void signOutNow()} />;
}

function MemberGate({ email, signOut: doSignOut }: { email: string; signOut: () => void }) {
  const me = useQuery({ queryKey: qk.me, queryFn: api.me, refetchInterval: ME_POLL_MS });
  const qc = useQueryClient();

  // First sign-in: no time zone on the account yet, so save the browser's.
  // Summaries and reminders go out in it. Once per tab; Account can change it.
  const zoneSaved = useRef(false);
  const needsZone = me.data !== undefined && !me.data.member.timezone;
  useEffect(() => {
    if (!needsZone || zoneSaved.current) return;
    zoneSaved.current = true;
    api
      .updateMe({ timezone: browserZone() })
      .then(() => qc.invalidateQueries({ queryKey: qk.me }))
      .catch(() => undefined);
  }, [needsZone, qc]);

  // Access removed while the tab is open: the next poll returns NOT_MEMBER.
  if (isApiError(me.error, "NOT_MEMBER")) return <NoAccess email={email} onSignOut={doSignOut} />;
  if (me.data) {
    return (
      <MeProvider
        member={me.data.member}
        unread={me.data.unreadMessages}
        notifications={me.data.notifications}
        signOut={doSignOut}
      >
        <Portal />
      </MeProvider>
    );
  }
  if (me.isPending) return <Splash text="Opening the portal" />;
  return (
    <div className="centered">
      <div className="auth">
        <h1>Could not open the portal</h1>
        <ErrorNote error={me.error} onRetry={() => void me.refetch()} />
        <div className="row">
          <button type="button" className="btn ghost" onClick={doSignOut}>
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
