/**
 * /unsubscribe?u={sub}&t={token}: the footer link in portal activity email.
 * No sign-in. It asks before it acts, because link scanners open every URL
 * in an email; the List-Unsubscribe header goes to the API directly instead.
 */
import { useEffect, useState } from "react";
import { config } from "../config";
import { LegalLinks } from "../ui/bits";
import { Mark } from "../ui/Brand";

type State = "ask" | "working" | "done" | "bad" | "failed";

export function Unsubscribe() {
  const params = new URLSearchParams(window.location.search);
  const sub = params.get("u") ?? "";
  const token = params.get("t") ?? "";
  const [state, setState] = useState<State>(sub && token ? "ask" : "bad");

  useEffect(() => {
    document.title = "Unsubscribe | NIL TV Portal";
  }, []);

  const confirm = async () => {
    setState("working");
    try {
      const res = await fetch(`${config.apiBase}/v1/unsubscribe?u=${encodeURIComponent(sub)}&t=${encodeURIComponent(token)}`, {
        method: "POST",
      });
      setState(res.ok ? "done" : res.status === 400 || res.status === 403 ? "bad" : "failed");
    } catch {
      setState("failed");
    }
  };

  return (
    <div className="centered">
      <div className="auth">
        <Mark />
        <h1>{state === "done" ? "You are unsubscribed" : "Portal emails"}</h1>
        <div className="panel">
          {state === "ask" || state === "working" ? (
            <>
              <p>Stop summary, announcement and schedule emails from the NIL TV Portal?</p>
              <p className="note">Notifications on your phone and the badge in the portal stay as they are.</p>
              <div className="row">
                <button type="button" className="btn" disabled={state === "working"} onClick={() => void confirm()}>
                  {state === "working" ? "Unsubscribing…" : "Unsubscribe"}
                </button>
              </div>
            </>
          ) : state === "done" ? (
            <>
              <p>The portal will not email you about activity any more.</p>
              <p className="note">To turn emails back on, open Account in the portal.</p>
              <div className="row">
                <a className="btn ghost" href="/">
                  Open the portal
                </a>
              </div>
            </>
          ) : state === "bad" ? (
            <p>
              This link is not complete. Open the newest email from the portal and try again, or turn emails off in Account.
            </p>
          ) : (
            <>
              <p role="alert">That did not go through. Try again in a moment.</p>
              <div className="row">
                <button type="button" className="btn" onClick={() => void confirm()}>
                  Try again
                </button>
              </div>
            </>
          )}
        </div>
        <LegalLinks />
      </div>
    </div>
  );
}
