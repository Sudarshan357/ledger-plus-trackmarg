import type { User, Group, LedgerMember, Workspace } from '@prisma/client';
import { prisma, type DbClient } from '../prisma.js';

export type GroupWithWorkspace = Group & { workspace: Workspace | null };
export type UserWithGroup = User & { group: GroupWithWorkspace; ledgerMember: LedgerMember | null };

export function findByGroupAndPhone(
  groupId: string,
  phone: string,
  client: DbClient = prisma,
): Promise<User | null> {
  return client.user.findFirst({ where: { groupId, phone } });
}

/// Every lookup that authorizes a request goes through a groupId-scoped query. Looking a user
/// up by id alone would work too, but scoping it here means a token whose groupId claim no
/// longer matches the user's group simply fails to resolve.
/// Pulls the group AND the Ledger+ membership in the same query. Both are needed on every
/// authenticated request, and the database is a long way away (Supabase, ap-northeast-2) -
/// fetching them separately spent an extra round trip per request for no reason.
export function findActiveByIdAndGroup(
  id: string,
  groupId: string,
  client: DbClient = prisma,
): Promise<UserWithGroup | null> {
  return client.user.findFirst({
    where: { id, groupId, active: true },
    include: { group: { include: { workspace: true } }, ledgerMember: true },
  });
}

export function findActiveByGroupAndPhone(
  groupId: string,
  phone: string,
  client: DbClient = prisma,
): Promise<User | null> {
  return client.user.findFirst({ where: { groupId, phone, active: true } });
}

/// The sign-in lookup for the group-code path: Ledger+ members of that group only, for the same
/// reason as findActiveByPhone below.
export function findActiveLedgerUserByGroupAndPhone(
  groupId: string,
  phone: string,
  client: DbClient = prisma,
): Promise<User | null> {
  return client.user.findFirst({ where: { groupId, phone, active: true, ledgerMember: { groupId } } });
}

/// Every active account registered against one phone number, across groups.
///
/// Phone numbers are unique per GROUP, not globally - the same person can be a partner in one
/// partnership and keep individual records in their own. Sign-in without a group code therefore
/// has to consider all of them and let the PIN pick, which is why this returns a list and the
/// caller refuses to guess when more than one PIN matches. Ordered oldest first so the outcome
/// does not depend on how the database happened to return rows.
///
/// Ledger+ accounts only. A User row with no Ledger+ membership (a transport-app account in a
/// shared database) is never a sign-in candidate here: its PIN must not be testable through this
/// app, and it could never have opened a session anyway.
export function findActiveByPhone(phone: string, client: DbClient = prisma): Promise<Array<User & { group: GroupWithWorkspace }>> {
  return client.user.findMany({
    where: { phone, active: true, ledgerMember: { isNot: null } },
    include: { group: { include: { workspace: true } } },
    orderBy: { createdAt: 'asc' },
    take: 10,
  });
}

export async function existsByUserCode(code: string, client: DbClient = prisma): Promise<boolean> {
  return (await client.user.count({ where: { userCode: code } })) > 0;
}

export function create(
  data: {
    groupId: string;
    name: string;
    phone: string;
    userCode: string;
    passwordHash: string;
  },
  client: DbClient = prisma,
): Promise<User> {
  // role: 'admin' for every Ledger+ partner. The shared Trackmarg Role enum only has
  // admin/driver, and in a two-person partnership neither partner is subordinate to the
  // other - equal peers is the accurate mapping, and it avoids altering an enum the transport
  // app depends on.
  return client.user.create({ data: { ...data, role: 'admin' } });
}

export function updatePasswordHash(
  id: string,
  passwordHash: string,
  client: DbClient = prisma,
): Promise<User> {
  return client.user.update({ where: { id }, data: { passwordHash } });
}

export function updateProfile(
  id: string,
  data: { name?: string; phone?: string },
  client: DbClient = prisma,
): Promise<User> {
  return client.user.update({ where: { id }, data });
}
