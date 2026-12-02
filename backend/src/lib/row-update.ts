/**
 * Field-level writes for passes that recompute a content row (the backfill
 * and the ingest tagging pass). Only the fields a pass changed are written,
 * on a row that still exists, so likes, views and anything else counted
 * while the pass ran are never rolled back to the values it read.
 */
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { Item } from "./shape";

/** Canonical JSON: object keys sorted, so key order never counts as a change. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Top-level fields that differ; the QC stamp time alone is not a change. */
export function diffFields(a: Item, b: Item): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const out: string[] = [];
  for (const k of keys) {
    let x = a[k];
    let y = b[k];
    if (k === "qc") {
      x = x && typeof x === "object" ? { ...(x as Item), at: undefined } : x;
      y = y && typeof y === "object" ? { ...(y as Item), at: undefined } : y;
    }
    if (canonical(x) !== canonical(y)) out.push(k);
  }
  return out;
}

/** SET the changed fields that have a value, REMOVE the ones that went away. */
export function updateChanged(table: string, pk: string, sk: string, row: Item, fields: readonly string[]): UpdateCommand {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const sets: string[] = [];
  const removes: string[] = [];
  fields.forEach((field, i) => {
    names[`#f${i}`] = field;
    if (row[field] === undefined) removes.push(`#f${i}`);
    else {
      values[`:v${i}`] = row[field];
      sets.push(`#f${i} = :v${i}`);
    }
  });
  return new UpdateCommand({
    TableName: table,
    Key: { PK: pk, SK: sk },
    ConditionExpression: "attribute_exists(PK)",
    UpdateExpression: [sets.length ? `SET ${sets.join(", ")}` : "", removes.length ? `REMOVE ${removes.join(", ")}` : ""].filter(Boolean).join(" "),
    ExpressionAttributeNames: names,
    ...(sets.length ? { ExpressionAttributeValues: values } : {}),
  });
}
