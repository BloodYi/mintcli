import type Database from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';

/**
 * Whether features keep their records in memory instead of the database. True for a test run that names
 * no database, so that tests neither need one nor touch the user's.
 *
 * Used by featureDatabase and by the features that store settings through appConfigDb: ACP, External MCP,
 * GitHub, Orchestrator, Scheduled Messages, Webhooks and Worktrees.
 */
export function keepsRecordsInMemory(): boolean {
  const isTest = process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isTest && !process.env.DATABASE_PATH;
}

/**
 * Returns the function a feature opens the shared database with. The tables in `schemaSql` are created on
 * first use; `upgrade` can then add columns that older installations lack.
 *
 * The returned function gives null when records have to stay in memory: in tests, while the database is
 * closed, and when the tables cannot be created. The last one loses the feature's records at the next
 * restart, so it is logged. A table name may be used by one feature only: `CREATE TABLE IF NOT EXISTS`
 * leaves another feature's table of that name in place (checked by feature-database.test.ts).
 *
 * Used by External MCP, Git, GitHub, Guest Links, Handoff, Orchestrator, Scheduled Messages, Webhooks,
 * Worktrees and the account quota repository.
 */
export function featureDatabase(
  feature: string,
  schemaSql: string,
  upgrade?: (db: Database.Database) => void,
): () => Database.Database | null {
  const prepared = new WeakSet<Database.Database>();
  let failureLogged = false;

  return () => {
    if (keepsRecordsInMemory()) return null;
    try {
      const db = getConnection();
      if (!db.open) return null;
      if (!prepared.has(db)) {
        db.exec(schemaSql);
        upgrade?.(db);
        prepared.add(db);
      }
      return db;
    } catch (error) {
      if (!failureLogged) {
        failureLogged = true;
        console.error(`[Database] ${feature}: the tables cannot be used, records are kept in memory until the next restart.`, error);
      }
      return null;
    }
  };
}
