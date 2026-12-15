/** Signed in to niltv.com, but no portal access (403 NOT_MEMBER). */
import { useEffect } from "react";
import { LegalLinks } from "../ui/bits";
import { Mark } from "../ui/Brand";

export function NoAccess({ email, onSignOut }: { email: string; onSignOut: () => void }) {
  useEffect(() => {
    document.title = "No access | NIL TV Portal";
  }, []);
  return (
    <div className="centered">
      <div className="auth">
        <Mark />
        <h1>No portal access</h1>
        <div className="panel">
          <p>
            You are signed in as <b>{email}</b>. This account does not have access to the NIL TV Portal.
          </p>
          <p>Have another account? Sign out and sign in with that one.</p>
          <div className="row">
            <button type="button" className="btn ghost" onClick={onSignOut}>
              Sign out
            </button>
          </div>
        </div>
        <LegalLinks />
      </div>
    </div>
  );
}
