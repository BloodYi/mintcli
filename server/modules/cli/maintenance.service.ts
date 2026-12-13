import { constants, accessSync, openSync, closeSync, statfsSync, rmSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

import Database from 'better-sqlite3';

/** Used by the CLI and workspace health panel. Reports no secrets, paths or account identifiers. */
export function diagnostics(database: string) {
  const checks = [
    { name: 'Node.js ' + process.versions.node, ok: Number(process.versions.node.split('.')[0]) >= 22 },
  ];
  const check = (name: string, run: () => boolean) => {
    try {
      checks.push({ name, ok: run() });
    } catch {
      checks.push({ name, ok: false });
    }
  };
  check('SQLite', () => {
    const db = new Database(database, { readonly: true, fileMustExist: true });
    try {
      return db.pragma('quick_check(1)', { simple: true }) === 'ok';
    } finally {
      db.close();
    }
  });
  check('磁盘可用空间 ≥ 1 GiB', () => {
    const stats = statfsSync(dirname(database));
    return stats.bavail * stats.bsize >= 2 ** 30;
  });
  for (const name of ['git', 'codex', 'claude', 'cursor-agent', 'opencode', 'agy']) {
    check(name, () =>
      (process.env.PATH || '').split(delimiter).some((dir) => {
        try {
          accessSync(join(dir, name), constants.X_OK);
          return true;
        } catch {
          return false;
        }
      }),
    );
  }
  return checks;
}

/** CLI online snapshot and offline restore always write a new, owner-only file. */
export async function copyWorkspaceDatabase(source: string, destination: string) {
  if (!destination || !source) throw new Error('Specify --file and a database path');
  const db = new Database(resolve(source), { readonly: true, fileMustExist: true });
  try {
    if (
      db.pragma('quick_check', { simple: true }) !== 'ok' ||
      !db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get()
    ) {
      throw new Error('Invalid mintcli database');
    }
    closeSync(openSync(destination, 'wx', 0o600));
    try {
      await db.backup(destination);
    } catch (error) {
      rmSync(destination, { force: true });
      throw error;
    }
  } finally {
    db.close();
  }
}
