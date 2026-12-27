import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

// A local capability bridges the loopback HTTP hop. Browser headers, forwarded IPs
// and User-Agent strings are not evidence of an authenticated connector or ID.
const context = new AsyncLocalStorage<string>();
const tickets = new Map<string, string>();
const salt = randomBytes(32);
const tag = (s: string) =>
  createHmac("sha256", salt).update(s).digest("hex").slice(0, 24);

export function issueTicket(auditId?: string) {
  if (!auditId || tickets.size >= 4096) return undefined;
  const ticket = randomUUID();
  tickets.set(ticket, auditId);
  return { ticket, revoke: () => tickets.delete(ticket) };
}

export const bindRuntimeAudit: RequestHandler = (req, res, next) => {
  const ticket = req.get("x-papr-loopback-ticket");
  const linked = ticket && tickets.get(ticket);
  if (linked) tickets.delete(ticket!);
  const id = linked || randomUUID();
  res.locals.auditId = id;
  context.run(id, next);
};

export function runtimeAuditHeaders(): Record<string, string> {
  const id = context.getStore();
  return id ? { "X-Papr-Audit-Id": id } : {};
}

// Per-process pseudonyms only. The client id comes from the verified token, not the UA.
export function connectorAudit(
  id: string,
  userId: string,
  clientId: string | undefined,
  connector: string,
) {
  return {
    event: "connector_call",
    request_id: id,
    actor: tag(`actor:${userId}`),
    client: clientId ? tag(`client:${clientId}`) : null,
    connector,
  };
}
