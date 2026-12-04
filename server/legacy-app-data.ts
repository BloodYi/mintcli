import fs from 'fs';
import path from 'path';

/**
 * Moves pre-rename data into ~/.mintcli once: ~/.cloudcli is renamed, and ~/.claude-code-ui's entries
 * (plugins, plugins.json, plugin-data, token-monitor) are moved in when not already present.
 * Each old directory becomes a relative symlink to ~/.mintcli, so absolute paths stored in transcripts,
 * plugin code and MCP configs keep resolving. Failures are logged and never block startup.
 * Called by load-env.ts at startup; kept free of side effects so tests can run it against a temporary home.
 */
export function migrateLegacyAppDataDirs(home: string): void {
  const target = path.join(home, '.mintcli');
  const isRealDirectory = (candidate: string) => {
    try { return fs.lstatSync(candidate).isDirectory(); } catch { return false; }
  };
  try {
    const legacy = path.join(home, '.cloudcli');
    if (isRealDirectory(legacy) && !fs.existsSync(target)) {
      fs.renameSync(legacy, target);
      fs.symlinkSync('.mintcli', legacy);
      console.log('[mintcli] moved ~/.cloudcli to ~/.mintcli');
    }
    const legacyUi = path.join(home, '.claude-code-ui');
    if (isRealDirectory(legacyUi)) {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      for (const entry of fs.readdirSync(legacyUi)) {
        if (!fs.existsSync(path.join(target, entry))) fs.renameSync(path.join(legacyUi, entry), path.join(target, entry));
      }
      if (fs.readdirSync(legacyUi).length === 0) {
        fs.rmdirSync(legacyUi);
        fs.symlinkSync('.mintcli', legacyUi);
        console.log('[mintcli] moved ~/.claude-code-ui into ~/.mintcli');
      }
    }
  } catch (error: any) {
    console.error('[mintcli] legacy data directory migration skipped:', error?.message || error);
  }
}
