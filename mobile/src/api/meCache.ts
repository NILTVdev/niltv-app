import type { MeResponse } from "@niltv/types";

type MembershipField = "follows" | "likes";

export function mergeMeResponse(
  current: MeResponse | undefined,
  updated: MeResponse,
  patch: Partial<MeResponse>,
): MeResponse {
  return current ? { ...current, ...patch } : updated;
}

export function restoreMeMembership(
  current: MeResponse | undefined,
  field: MembershipField,
  id: string,
  wasMember: boolean,
): MeResponse | undefined {
  if (!current) return current;
  const values = current[field];
  const restored = wasMember
    ? values.includes(id)
      ? values
      : [...values, id]
    : values.filter((value) => value !== id);
  return { ...current, [field]: restored };
}
