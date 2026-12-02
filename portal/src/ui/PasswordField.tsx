/**
 * A password input with a Show / Hide button inside its right edge. With
 * `strength`, it also shows the strength meter and the requirement checklist
 * (new-password fields only, never plain sign-in).
 */
import { type ReactNode, useRef, useState } from "react";
import { MET_COLOR, STRENGTH_STYLE, UNMET_COLOR, checkRequirements, passwordStrength } from "../lib/passwordStrength";

interface Props {
  id: string;
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  autoComplete: "current-password" | "new-password";
  required?: boolean;
  /** Show the strength meter and requirement checklist under the input. */
  strength?: boolean;
}

export function PasswordField({ id, label, value, onChange, autoComplete, required, strength }: Props) {
  const [shown, setShown] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const helpId = `${id}-rules`;

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="pw-wrap">
        <input
          ref={inputRef}
          id={id}
          type={shown ? "text" : "password"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete={autoComplete}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-describedby={strength ? helpId : undefined}
          required={required}
        />
        <button
          type="button"
          className="pw-toggle"
          aria-label={shown ? "Hide password" : "Show password"}
          aria-pressed={shown}
          aria-controls={id}
          // A pointer click leaves focus (and the caret) in the input.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setShown((s) => !s)}
        >
          {shown ? "Hide" : "Show"}
        </button>
      </div>
      {strength ? <PasswordStrength id={helpId} password={value} /> : null}
    </div>
  );
}

/** The 4-segment meter, its label and the requirement checklist. */
export function PasswordStrength({ id, password }: { id?: string; password: string }) {
  const level = passwordStrength(password);
  const { color, segments } = STRENGTH_STYLE[level];
  const rules = checkRequirements(password);
  return (
    <div className="pw-strength" id={id}>
      <div className="pw-meter" aria-hidden="true">
        {[1, 2, 3, 4].map((n) => (
          <span key={n} style={n <= segments ? { background: color } : undefined} />
        ))}
      </div>
      <p className="pw-level" aria-live="polite">
        Password strength: <strong style={{ color }}>{level}</strong>
      </p>
      <ul className="pw-rules" role="list">
        {rules.map((r) => (
          <li key={r.id} role="listitem" style={{ color: r.met ? MET_COLOR : UNMET_COLOR }}>
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
              <rect x="1.5" y="1.5" width="13" height="13" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
              {r.met ? (
                <path d="M4.5 8.2l2.3 2.3 4.7-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              ) : null}
            </svg>
            <span>{r.label}</span>
            <span className="sr-only">{r.met ? ", met" : ", not met"}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
