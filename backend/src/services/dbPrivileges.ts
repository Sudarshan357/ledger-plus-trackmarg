// What the database lets the app's own connection do - checked from that connection, as that role.
// See docs/DATABASE_ROLES.md and migration 0013.
//
// Used by `npm run db:verify-roles` (the staging/production gate) and at server start, where a
// schema that is behind the code always stops the start, and a connection with more power than the
// runtime role is reported - and stops the start too when DATABASE_REQUIRE_RUNTIME_ROLE=1.
import fs from 'node:fs';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';

export interface PrivilegeCheck {
  check: string;
  ok: boolean;
  detail: string;
}

/// The tables the app deletes rows from (0013). Anything else with DELETE is more than it needs.
const DELETE_TABLES = ['ledger.LedgerPinThrottle', 'ledger.LedgerTransaction'];

const APP_SCHEMAS = `n.nspname IN ('public', 'ledger')`;

export async function checkRuntimePrivileges(db: PrismaClient): Promise<PrivilegeCheck[]> {
  const out: PrivilegeCheck[] = [];
  const add = (check: string, ok: boolean, detail: string) => out.push({ check, ok, detail });
  const rows = <T>(sql: string) => db.$queryRawUnsafe<T[]>(sql);

  const [me] = await rows<{ role: string; rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolreplication: boolean; rolbypassrls: boolean }>(
    `SELECT current_user AS role, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user`,
  );
  const powers = (['rolsuper', 'rolcreaterole', 'rolcreatedb', 'rolreplication', 'rolbypassrls'] as const).filter((k) => me[k]);
  add('role has no special attributes', powers.length === 0, powers.length ? `${me.role} has ${powers.join(', ')}` : `${me.role}: none`);

  const [member] = await rows<{ ok: boolean }>(`SELECT "ledger"."is_runtime_role"() AS ok`);
  add('role is a direct member of ledger_runtime', member.ok, member.ok ? 'yes' : `${me.role} is not`);

  const owned = await rows<{ name: string }>(
    `SELECT n.nspname || '.' || c.relname AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE ${APP_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm', 'S') AND pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE')
     UNION ALL
     SELECT n.nspname || '.' || p.proname || '()' FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE ${APP_SCHEMAS} AND pg_catalog.pg_has_role(current_user, p.proowner, 'USAGE')
     UNION ALL
     SELECT n.nspname FROM pg_catalog.pg_namespace n WHERE ${APP_SCHEMAS} AND pg_catalog.pg_has_role(current_user, n.nspowner, 'USAGE')`,
  );
  // Ownership is what ALTER TABLE, DROP and DISABLE TRIGGER need.
  add('owns no table, function or schema (cannot ALTER, DROP or DISABLE TRIGGER)', owned.length === 0, owned.length ? `owns ${owned.slice(0, 5).map((r) => r.name).join(', ')}${owned.length > 5 ? ', …' : ''}` : 'none');

  const [create] = await rows<{ public: boolean; ledger: boolean }>(
    `SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS public, has_schema_privilege(current_user, 'ledger', 'CREATE') AS ledger`,
  );
  add('cannot create objects in public or ledger', !create.public && !create.ledger, `public: ${create.public}, ledger: ${create.ledger}`);

  const excessive = await rows<{ name: string; priv: string }>(
    `SELECT n.nspname || '.' || c.relname AS name, p.priv FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN (VALUES ('TRUNCATE'), ('TRIGGER'), ('REFERENCES')) AS p(priv)
      WHERE ${APP_SCHEMAS} AND c.relkind IN ('r', 'p') AND has_table_privilege(current_user, c.oid, p.priv)`,
  );
  add('no TRUNCATE, TRIGGER or REFERENCES on any table', excessive.length === 0, excessive.length ? excessive.slice(0, 5).map((r) => `${r.priv} on ${r.name}`).join(', ') : 'none');

  const deletable = (
    await rows<{ name: string }>(
      `SELECT n.nspname || '.' || c.relname AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE ${APP_SCHEMAS} AND c.relkind IN ('r', 'p') AND has_table_privilege(current_user, c.oid, 'DELETE') ORDER BY 1`,
    )
  ).map((r) => r.name);
  const extraDelete = deletable.filter((t) => !DELETE_TABLES.includes(t));
  add('DELETE only on the tables the app deletes from', extraDelete.length === 0, extraDelete.length ? `also on ${extraDelete.slice(0, 5).join(', ')}${extraDelete.length > 5 ? ', …' : ''}` : deletable.join(', '));

  const [mig] = await rows<{ w: boolean }>(
    `SELECT has_table_privilege(current_user, '"ledger"."_migrations"', 'INSERT, UPDATE, DELETE') AS w`,
  );
  add('cannot write the migration record', !mig.w, mig.w ? 'can' : 'read-only');

  const bypass = await db.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT set_config('ledger.write_mode', 'maintenance', true)`);
    return (await tx.$queryRawUnsafe<Array<{ mode: string }>>(`SELECT "ledger"."write_mode"() AS mode`))[0].mode;
  });
  add("setting ledger.write_mode = 'maintenance' does not bypass the guards", bypass === '', `write_mode() sees '${bypass}'`);

  const [purge] = await rows<{ x: boolean }>(`SELECT has_function_privilege(current_user, '"ledger"."purge_group"(text)', 'EXECUTE') AS x`);
  add('cannot run purge_group()', !purge.x, purge.x ? 'can' : 'cannot');

  let replica = 'refused';
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      replica = 'allowed';
      throw new Error('rollback');
    });
  } catch {
    /* refused (permission denied), or our own rollback */
  }
  add('cannot switch triggers off with session_replication_role', replica === 'refused', replica);

  // The Supabase Data API's roles. Absent outside Supabase.
  const apiRoles = (await rows<{ rolname: string }>(`SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon', 'authenticated') ORDER BY 1`)).map((r) => r.rolname);
  if (apiRoles.length === 0) {
    add('API roles (anon, authenticated) have no access to the tables', true, 'not present on this server');
  } else {
    const exposed = await rows<{ who: string; name: string }>(
      `SELECT r.rolname AS who, n.nspname || '.' || c.relname AS name
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN pg_catalog.pg_roles r
        WHERE ${APP_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm') AND r.rolname IN ('anon', 'authenticated')
          AND has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE')`,
    );
    add('API roles (anon, authenticated) have no access to the tables', exposed.length === 0, exposed.length ? exposed.slice(0, 5).map((r) => `${r.who}: ${r.name}`).join(', ') : `${apiRoles.join(', ')}: none`);
  }

  const rls = await rows<{ name: string; on: boolean }>(
    `SELECT c.relname AS name, c.relrowsecurity AS on FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('Group', 'User', 'Session') ORDER BY 1`,
  );
  const off = rls.filter((r) => !r.on).map((r) => r.name);
  add('row-level security on public.Group, User, Session', rls.length === 3 && off.length === 0, off.length ? `off on ${off.join(', ')}` : 'on');

  return out;
}

/// Migration files this build ships that the database has not applied. Non-empty means the code is
/// ahead of the schema: run the migrations (as the owner) before starting it.
export async function missingMigrations(db: PrismaClient, migrationsDir: string): Promise<string[]> {
  const shipped = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql'));
  // A database that has never been migrated has no record at all: everything is missing.
  const [record] = await db.$queryRawUnsafe<Array<{ present: boolean }>>(`SELECT to_regclass('"ledger"."_migrations"') IS NOT NULL AS present`);
  const applied = new Set(
    record?.present
      ? (await db.$queryRawUnsafe<Array<{ name: string }>>(`SELECT "name" FROM "ledger"."_migrations"`)).map((r) => r.name)
      : [],
  );
  return shipped.filter((f) => !applied.has(f)).sort();
}

export function migrationsDirOf(projectRoot: string): string {
  return path.join(projectRoot, 'prisma', 'migrations');
}
