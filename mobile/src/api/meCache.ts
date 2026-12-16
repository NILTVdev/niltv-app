import type { MeResponse } from "@niltv/types";

type MembershipField = "follows" | "likes";

export function mergeMeResponse(
  current: MeResponse | undefined,
  updated: MeResponse,
  patch: Partial<MeResponse>,
): MeResponse | undefined {
  if (!current || current.userId !== updated.userId) return current;
  return { ...current, ...patch };
}

export function restoreMeMembership(
  current: MeResponse | undefined,
  expectedUserId: string,
  field: MembershipField,
  id: string,
  wasMember: boolean,
): MeResponse | undefined {
  if (!current || current.userId !== expectedUserId) return current;
  const values = current[field];
  const restored = wasMember
    ? values.includes(id)
      ? values
      : [...values, id]
    : values.filter((value) => value !== id);
  return { ...current, [field]: restored };
}
