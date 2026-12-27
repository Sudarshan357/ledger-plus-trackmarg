import type { Response } from 'express';

// Real-time push. Two scopes:
//   * group - partnership changes, which every partner of the group may see;
//   * user  - changes to one user's PRIVATE individual records, which their partner must not even
//             learn happened. Only that user's own streams receive these.
// Keyed by ids, never by group code (which support can change and later reassign).
const clientsByGroup = new Map<string, Set<Response>>();
const clientsByUser = new Map<string, Set<Response>>();

function add(map: Map<string, Set<Response>>, key: string, res: Response): void {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key)!.add(res);
}

function remove(map: Map<string, Set<Response>>, key: string, res: Response): void {
  const clients = map.get(key);
  if (!clients) return;
  clients.delete(res);
  if (clients.size === 0) map.delete(key);
}

export function subscribe(groupId: string, res: Response, userId?: string): void {
  add(clientsByGroup, groupId, res);
  if (userId) add(clientsByUser, userId, res);
}

export function unsubscribe(groupId: string, res: Response, userId?: string): void {
  remove(clientsByGroup, groupId, res);
  if (userId) remove(clientsByUser, userId, res);
}

export function subscriberCount(groupId: string): number {
  return clientsByGroup.get(groupId)?.size ?? 0;
}

export type LedgerEvent =
  | 'ledger-changed'
  | 'session-changed'
  | 'partner-joined'
  | 'account-frozen'
  | 'account-unfrozen';

export type UserEvent = 'individual-changed';

function write(clients: Set<Response> | undefined, event: string, payload: Record<string, unknown>): void {
  if (!clients) return;
  const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) res.write(data);
}

/// Called only after the change has committed.
export function broadcast(groupId: string, event: LedgerEvent, payload: Record<string, unknown> = {}): void {
  write(clientsByGroup.get(groupId), event, payload);
}

/// Called only after the change has committed. Reaches only the given user's own streams.
export function broadcastToUser(userId: string, event: UserEvent, payload: Record<string, unknown> = {}): void {
  write(clientsByUser.get(userId), event, payload);
}

/// Identifies the browser tab that caused a change, so it can ignore the echo of its own event.
export function actorOf(req: { headers: Record<string, unknown> }): string {
  const header = req.headers['x-ledger-client'];
  return typeof header === 'string' ? header.slice(0, 64) : '';
}
