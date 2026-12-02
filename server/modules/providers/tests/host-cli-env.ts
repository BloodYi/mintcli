import { after } from 'node:test';

/**
 * Side-effect module for the provider CLI status and route tests; import it FIRST.
 *
 * A mintcli host (including an agent shell running inside mintcli) exports the
 * managed-CLI switch and the live Antigravity bridge URL. Several services read
 * them while their modules load, so they must be gone before those imports run:
 * otherwise tests probe the real installs and bridge, and an update route test
 * can start a real managed CLI update on the host.
 */
const HOST_KEYS = ['MINTCLI_MANAGED_CLIS', 'MINTCLI_CLI_ROOT', 'ANTIGRAVITY_WEB_URL'] as const;
const hostValues = new Map(HOST_KEYS.map((key) => [key, process.env[key]]));
for (const key of HOST_KEYS) delete process.env[key];

after(() => {
  for (const [key, value] of hostValues) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
