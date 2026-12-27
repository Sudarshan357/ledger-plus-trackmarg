// CREATE OR REPLACE FUNCTION never fails: a migration that reuses an existing function's name
// silently replaces it. That happened once in development - 0012's guard for auth sessions was
// named like 0006's guard for LEDGER sessions, and replaced it, so every financial session update
// ran the wrong guard. Every redefinition must be on purpose, and listed here.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../../../prisma/migrations');

/// Function -> the migrations that (re)define it, in order. A new entry means a guard is being
/// changed on purpose: say which migration, and why, in that migration's header.
const INTENDED_REDEFINITIONS: Record<string, string[]> = {
  '"ledger"."guard_transaction_write"': ['0006_financial_integrity.sql', '0008_ledger_types_individual_records.sql'],
  '"ledger"."guard_individual_entry_write"': ['0008_ledger_types_individual_records.sql', '0009_individual_sessions.sql'],
  '"ledger"."guard_individual_session_write"': ['0009_individual_sessions.sql', '0011_workspace_type_invites_settlement_events.sql'],
  '"ledger"."write_mode"': ['0006_financial_integrity.sql', '0013_runtime_role.sql'],
  // 0015 admits 'local-test' sessions on a database marked for local testing, and nowhere else.
  // 0016: passkeys removed; a phone + PIN sign-in ('pin') opens a session that can see the books.
  '"ledger"."guard_auth_session_write"': ['0012_passkeys_sessions_recovery.sql', '0015_local_test_sessions.sql', '0016_pin_sign_in.sql'],
};

describe('migration functions', () => {
  it('no migration replaces a function an earlier one defined, unless it is meant to', () => {
    const definedIn = new Map<string, string[]>();
    for (const file of fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      for (const m of sql.matchAll(/CREATE (?:OR REPLACE )?FUNCTION ("[a-z_]+"\."[a-z_]+")/g)) {
        const files = definedIn.get(m[1]) ?? [];
        if (!files.includes(file)) files.push(file);
        definedIn.set(m[1], files);
      }
    }
    const redefined = Object.fromEntries([...definedIn].filter(([, files]) => files.length > 1));
    expect(redefined).toEqual(INTENDED_REDEFINITIONS);
  });

  it('auth sessions and ledger sessions are guarded by their own functions', async () => {
    const c = new Client({ connectionString: process.env.TEST_OWNER_DATABASE_URL ?? process.env.DATABASE_URL });
    await c.connect();
    try {
      const rows = (
        await c.query(
          `SELECT t.tgrelid::regclass::text AS tbl, p.proname AS fn FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
            WHERE t.tgname IN ('Session_guard', 'LedgerSession_guard') ORDER BY 1`,
        )
      ).rows;
      expect(rows).toEqual([
        { tbl: '"Session"', fn: 'guard_auth_session_write' },
        { tbl: 'ledger."LedgerSession"', fn: 'guard_session_write' },
      ]);
    } finally {
      await c.end();
    }
  });
});
