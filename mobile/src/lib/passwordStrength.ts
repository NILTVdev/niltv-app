/**
 * Password rules and strength scoring shared by every new-password field.
 *
 * The rules mirror the Cognito pool policy (dev and prod): at least 8
 * characters with an uppercase letter, a lowercase letter and a number.
 * Symbols are optional. The website, portal and dashboard use the same rules,
 * labels, colors and scoring, so keep them in step.
 */

export type PasswordRuleId = "length" | "upper" | "lower" | "number";

export type PasswordRule = {
  id: PasswordRuleId;
  /** Checklist row text. */
  label: string;
  /** Short phrase used in submit errors ("Your password still needs: ..."). */
  need: string;
  test: (pw: string) => boolean;
};

export const PASSWORD_MIN_LENGTH = 8;

export const PASSWORD_RULES: readonly PasswordRule[] = [
  {
    id: "length",
    label: "At least 8 characters",
    need: "8+ characters",
    test: (pw) => pw.length >= PASSWORD_MIN_LENGTH,
  },
  { id: "upper", label: "An uppercase letter", need: "an uppercase letter", test: (pw) => /[A-Z]/.test(pw) },
  { id: "lower", label: "A lowercase letter", need: "a lowercase letter", test: (pw) => /[a-z]/.test(pw) },
  { id: "number", label: "A number", need: "a number", test: (pw) => /[0-9]/.test(pw) },
];

export type PasswordRuleResult = { id: PasswordRuleId; label: string; met: boolean };

/** Every rule with whether the password meets it, in checklist order. */
export function checkPasswordRules(pw: string): PasswordRuleResult[] {
  return PASSWORD_RULES.map((r) => ({ id: r.id, label: r.label, met: r.test(pw) }));
}

/** Short phrases for the rules the password still misses: [] means acceptable. */
export function passwordIssues(pw: string): string[] {
  return PASSWORD_RULES.filter((r) => !r.test(pw)).map((r) => r.need);
}

export type PasswordStrength = "Poor" | "Fair" | "Good" | "Strong";

/** Fixed meter colors. They are not theme tokens: they must read on dark and light. */
export const PASSWORD_COLORS = {
  red: "#E5484D",
  orange: "#F2994A",
  yellow: "#E2C044",
  green: "#30A46C",
} as const;

export const STRENGTH_META: Record<PasswordStrength, { segments: 1 | 2 | 3 | 4; color: string }> = {
  Poor: { segments: 1, color: PASSWORD_COLORS.red },
  Fair: { segments: 2, color: PASSWORD_COLORS.orange },
  Good: { segments: 3, color: PASSWORD_COLORS.yellow },
  Strong: { segments: 4, color: PASSWORD_COLORS.green },
};

/**
 * Strength label for the meter.
 * - Empty, or half the requirements or fewer met: Poor.
 * - Any requirement still unmet: Fair.
 * - All met: count extras (length >= 12, a symbol, length >= 16);
 *   two or more extras is Strong, otherwise Good.
 */
export function passwordStrength(pw: string): PasswordStrength {
  if (!pw) return "Poor";
  const results = checkPasswordRules(pw);
  const met = results.filter((r) => r.met).length;
  if (met <= results.length / 2) return "Poor";
  if (met < results.length) return "Fair";
  const extras =
    Number(pw.length >= 12) + Number(/[^A-Za-z0-9]/.test(pw)) + Number(pw.length >= 16);
  return extras >= 2 ? "Strong" : "Good";
}
