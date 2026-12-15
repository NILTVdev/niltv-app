/**
 * Email + password (Cognito SRP), account creation and the code flows. The
 * portal and niltv.com share one account: one made here works on niltv.com,
 * and a password changed on either changes it for both.
 */
import { type FormEvent, useEffect, useRef, useState } from "react";
import { NotConfirmedError, confirmPassword, confirmSignUp, forgotPassword, resendCode, signIn, signUp } from "../auth";
import { inviteFromUrl, latestBirthdate, returnFromSite } from "../lib/signup";
import { LegalLinks } from "../ui/bits";
import { Mark } from "../ui/Brand";
import { PasswordField } from "../ui/PasswordField";

type Mode = "signin" | "signup" | "forgot" | "reset" | "confirm";

/** The pool's pre-sign-up check refuses anyone younger (backend handlers/cognito/pre-signup.ts). */
const MIN_AGE = 13;

/** `notice` explains why sign-in is showing, such as a session that ended. */
export function SignIn({ onSignedIn, notice: initialNotice }: { onSignedIn: (email: string) => void; notice?: string }) {
  const [invite] = useState(() => inviteFromUrl(window.location.pathname, window.location.search));
  const [fromSite] = useState(() => returnFromSite(window.location.search));
  const [mode, setMode] = useState<Mode>(invite.create ? "signup" : "signin");
  const [email, setEmail] = useState(invite.email || fromSite.email);
  const [name, setName] = useState("");
  const [birthdate, setBirthdate] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(
    initialNotice ??
      (fromSite.back ? "Your niltv.com account is ready. Sign in with the same email and password to open the portal." : null),
  );
  const headingRef = useRef<HTMLHeadingElement>(null);

  const titles: Record<Mode, string> = {
    signin: "Sign in",
    signup: "Create your account",
    forgot: "Reset your password",
    reset: "Set a new password",
    confirm: "Check your email",
  };

  useEffect(() => {
    document.title = `${titles[mode]} | NIL TV Portal`;
  });

  /** Signed in: drop an old invite path so a sign-out does not show its notice again. */
  const finish = (signedIn: string) => {
    if (invite.create || fromSite.back) window.history.replaceState(null, "", "/");
    onSignedIn(signedIn);
  };

  const switchTo = (next: Mode, message: string | null = null) => {
    setMode(next);
    setError(null);
    setNotice(message);
    window.setTimeout(() => headingRef.current?.focus(), 0);
  };

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const submitSignIn = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      try {
        finish(await signIn(email, password));
      } catch (err) {
        if (!(err instanceof NotConfirmedError)) throw err;
        switchTo("confirm", "This account is not confirmed yet. Enter the code from your email, or send a new one.");
      }
    });
  };

  const submitSignUp = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !birthdate) return setError("Name and birthdate are required.");
    void run(async () => {
      await signUp({ email, password, name, birthdate });
      switchTo("confirm", `We sent a confirmation code to ${email.trim()}.`);
    });
  };

  const submitConfirm = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await confirmSignUp(email, code);
      setCode("");
      try {
        finish(await signIn(email, password));
      } catch {
        switchTo("signin", "Account confirmed. Sign in.");
      }
    });
  };

  const sendNewCode = () => {
    void run(async () => {
      await resendCode(email);
      setNotice(`A new code is on its way to ${email.trim()}.`);
    });
  };

  const submitForgot = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await forgotPassword(email);
      switchTo("reset", `If ${email.trim()} has a niltv.com account, a code is on its way there.`);
    });
  };

  const submitReset = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await confirmPassword(email, code.trim(), newPassword);
      setPassword("");
      setCode("");
      setNewPassword("");
      switchTo("signin", "Password changed. Sign in with the new one.");
    });
  };

  return (
    <div className="centered">
      <div className="auth">
        <Mark tagline />
        <span className="slash" aria-hidden="true" />
        <h1 ref={headingRef} tabIndex={-1}>
          {titles[mode]}
        </h1>
        {mode === "signin" ? <p>Use your niltv.com account.</p> : null}
        {notice ? (
          <p className="okmsg" role="status">
            {notice}
          </p>
        ) : null}
        {error ? (
          <p className="err" role="alert">
            {error}
          </p>
        ) : null}

        {mode === "signin" ? (
          <form className="panel" onSubmit={submitSignIn}>
            <div className="field">
              <label htmlFor="si-email">Email</label>
              <input
                id="si-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                required
              />
            </div>
            <PasswordField
              id="si-password"
              label="Password"
              value={password}
              onChange={setPassword}
              autoComplete="current-password"
              required
            />
            <button className="btn" type="submit" disabled={busy || !email.trim() || !password}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <button type="button" className="linkbtn" onClick={() => switchTo("forgot")}>
                Forgot password?
              </button>
              <button type="button" className="linkbtn" onClick={() => switchTo("signup")}>
                No account yet? Create one
              </button>
            </div>
          </form>
        ) : null}

        {mode === "signup" ? (
          <form className="panel" onSubmit={submitSignUp}>
            <p className="note">This makes your niltv.com account. The same account signs you in here and on niltv.com.</p>
            <div className="field">
              <label htmlFor="su-name">Name</label>
              <input
                id="su-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="name"
                maxLength={80}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="su-email">Email</label>
              <input
                id="su-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                required
              />
            </div>
            <PasswordField
              id="su-password"
              label="Password"
              value={password}
              onChange={setPassword}
              autoComplete="new-password"
              required
              strength
            />
            <div className="field">
              <label htmlFor="su-dob">Birthdate</label>
              <input
                id="su-dob"
                type="date"
                value={birthdate}
                max={latestBirthdate(MIN_AGE)}
                onChange={(e) => setBirthdate(e.target.value)}
                autoComplete="bday"
                required
              />
            </div>
            <button className="btn" type="submit" disabled={busy || !email.trim() || !password}>
              {busy ? "Creating…" : "Create account"}
            </button>
            <p className="hint">
              By creating an account you agree to the <a href="https://niltv.com/legal/terms/">Terms of Use</a> and{" "}
              <a href="https://niltv.com/legal/privacy/">Privacy Policy</a>.
            </p>
            <div className="row">
              <button type="button" className="linkbtn" onClick={() => switchTo("signin")}>
                Have an account? Sign in
              </button>
            </div>
          </form>
        ) : null}

        {mode === "confirm" ? (
          <form className="panel" onSubmit={submitConfirm}>
            <div className="field">
              <label htmlFor="cc-code">Code from the email</label>
              <input
                id="cc-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                required
              />
            </div>
            <button className="btn" type="submit" disabled={busy || !code.trim()}>
              {busy ? "Confirming…" : "Confirm"}
            </button>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <button type="button" className="linkbtn" disabled={busy} onClick={sendNewCode}>
                Send a new code
              </button>
              <button type="button" className="linkbtn" onClick={() => switchTo("signin")}>
                Back to sign in
              </button>
            </div>
          </form>
        ) : null}

        {mode === "forgot" ? (
          <form className="panel" onSubmit={submitForgot}>
            <p className="note">Enter your account email. We send a code to reset the password.</p>
            <div className="field">
              <label htmlFor="fp-email">Email</label>
              <input
                id="fp-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                required
              />
            </div>
            <button className="btn" type="submit" disabled={busy || !email.trim()}>
              {busy ? "Sending…" : "Send the code"}
            </button>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <button type="button" className="linkbtn" onClick={() => switchTo("signin")}>
                Back to sign in
              </button>
              <button type="button" className="linkbtn" onClick={() => switchTo("reset")}>
                I have a code
              </button>
            </div>
          </form>
        ) : null}

        {mode === "reset" ? (
          <form className="panel" onSubmit={submitReset}>
            <div className="field">
              <label htmlFor="rp-email">Email</label>
              <input
                id="rp-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                required
              />
            </div>
            <div className="field">
              <label htmlFor="rp-code">Code from the email</label>
              <input
                id="rp-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                required
              />
            </div>
            <PasswordField
              id="rp-new"
              label="New password"
              value={newPassword}
              onChange={setNewPassword}
              autoComplete="new-password"
              required
              strength
            />
            <button className="btn" type="submit" disabled={busy || !email.trim() || !code.trim() || !newPassword}>
              {busy ? "Saving…" : "Set new password"}
            </button>
            <div className="row">
              <button type="button" className="linkbtn" onClick={() => switchTo("signin")}>
                Back to sign in
              </button>
            </div>
          </form>
        ) : null}

        <LegalLinks />
      </div>
    </div>
  );
}
