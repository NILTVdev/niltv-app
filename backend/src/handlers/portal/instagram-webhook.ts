/**
 * Meta webhook endpoint for the Instagram connect app (no sign-in; Meta
 * calls it). The Unified Login setup asks for a verified HTTPS callback.
 *
 *   GET  /v1/instagram/webhook   subscription check: echo hub.challenge when
 *                                hub.verify_token matches the SSM value
 *   POST /v1/instagram/webhook   a notification: accepted only with a valid
 *                                X-Hub-Signature-256 (HMAC of the raw body with
 *                                the app secret). Logged as counts and field
 *                                names only; nothing is stored yet.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { appSecretOnly, webhookVerifyToken } from "../../lib/portal/instagram";

const text = (statusCode: number, body = ""): APIGatewayProxyStructuredResultV2 => ({
  statusCode,
  headers: { "content-type": "text/plain", "cache-control": "no-store" },
  body,
});

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** True when the header is sha256=HMAC(secret, raw body). */
export function validSignature(raw: Buffer, header: string | undefined, secret: string): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  return same(expected, header);
}

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
  const method = event.requestContext?.http?.method;
  if (method === "GET") {
    const q = event.queryStringParameters ?? {};
    const expected = await webhookVerifyToken();
    if (!expected || q["hub.mode"] !== "subscribe" || !same(q["hub.verify_token"] ?? "", expected)) return text(403);
    return text(200, (q["hub.challenge"] ?? "").slice(0, 200));
  }
  if (method === "POST") {
    const secret = await appSecretOnly();
    const raw = Buffer.from(event.body ?? "", event.isBase64Encoded ? "base64" : "utf8");
    const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (!secret || !validSignature(raw, headers["x-hub-signature-256"], secret)) return text(403);
    try {
      const body = JSON.parse(raw.toString("utf8")) as { object?: unknown; entry?: { changes?: { field?: unknown }[] }[] };
      const entries = Array.isArray(body.entry) ? body.entry : [];
      const fields = [...new Set(entries.flatMap((e) => (e.changes ?? []).map((c) => String(c.field))))];
      console.log(JSON.stringify({ portal: "instagram-webhook", object: String(body.object), entries: entries.length, fields }));
    } catch {
      console.log(JSON.stringify({ portal: "instagram-webhook", parse: "not json" }));
    }
    return text(200, "ok");
  }
  return text(405);
};
