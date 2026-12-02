/**
 * The account password rule (Cognito pool, dev and prod) and the strength
 * score shown under every new-password field. The website, dashboard and
 * mobile app use the same rule, levels and colors.
 */

export interface PasswordRequirement {
  id: "length" | "upper" | "lower" | "number";
  label: string;
  test: (password: string) => boolean;
}

export const PASSWORD_REQUIREMENTS: readonly PasswordRequirement[] = [
  { id: "length", label: "At least 8 characters", test: (p) => p.length >= 8 },
  { id: "upper", label: "An uppercase letter", test: (p) => /[A-Z]/.test(p) },
  { id: "lower", label: "A lowercase letter", test: (p) => /[a-z]/.test(p) },
  { id: "number", label: "A number", test: (p) => /[0-9]/.test(p) },
];

export type StrengthLevel = "Poor" | "Fair" | "Good" | "Strong";

export const STRENGTH_STYLE: Record<StrengthLevel, { color: string; segments: 1 | 2 | 3 | 4 }> = {
  Poor: { color: "#E5484D", segments: 1 },
  Fair: { color: "#F2994A", segments: 2 },
  Good: { color: "#E2C044", segments: 3 },
  Strong: { color: "#30A46C", segments: 4 },
};

export const MET_COLOR = "#30A46C";
export const UNMET_COLOR = "#E5484D";

export interface RequirementResult {
  id: PasswordRequirement["id"];
  label: string;
  met: boolean;
}

export function checkRequirements(password: string): RequirementResult[] {
  return PASSWORD_REQUIREMENTS.map((r) => ({ id: r.id, label: r.label, met: r.test(password) }));
}

/** True when the password satisfies every rule of the account policy. */
export function meetsPasswordPolicy(password: string): boolean {
  return PASSWORD_REQUIREMENTS.every((r) => r.test(password));
}

export function passwordStrength(password: string): StrengthLevel {
  const met = checkRequirements(password).filter((r) => r.met).length;
  const total = PASSWORD_REQUIREMENTS.length;
  if (met <= total / 2) return "Poor";
  if (met < total) return "Fair";
  const extras =
    Number(password.length >= 12) + Number(/[^A-Za-z0-9]/.test(password)) + Number(password.length >= 16);
  return extras >= 2 ? "Strong" : "Good";
}
