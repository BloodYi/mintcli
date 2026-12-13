import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
// `/var/tmp` is explicitly permitted by `isForbiddenSystemPath`, so fixtures stay
// valid even when the repository itself is checked out under `/opt/mintcli`.
const fixtureParent = process.platform === 'win32' ? testDir : '/var/tmp';
const fixtureRoot = await realpath(await mkdtemp(path.join(fixtureParent, 'mintcli-workspace-roots-fixture-')));
const customRoot = path.join(fixtureRoot, 'workspaces');
const extraRoot = path.join(fixtureRoot, 'extra-disk');
await mkdir(customRoot, { recursive: true });
await mkdir(extraRoot, { recursive: true });

const previousRoot = process.env.WORKSPACES_ROOT;
const previousAllowed = process.env.WORKSPACES_ALLOWED_ROOTS;
process.env.WORKSPACES_ROOT = customRoot;
process.env.WORKSPACES_ALLOWED_ROOTS = extraRoot;

const { validateWorkspacePath, getAllowedWorkspaceRoots, getWorkspaceRootShortcuts } = await import('@/shared/utils.js');

test('validateWorkspacePath allows choosing paths under primary or extra allowed roots and expands tilde', async (t) => {
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.WORKSPACES_ROOT;
    else process.env.WORKSPACES_ROOT = previousRoot;
    if (previousAllowed === undefined) delete process.env.WORKSPACES_ALLOWED_ROOTS;
    else process.env.WORKSPACES_ALLOWED_ROOTS = previousAllowed;
    await rm(fixtureRoot, { recursive: true, force: true });
  });

  const roots = getAllowedWorkspaceRoots();
  assert.ok(roots.includes(customRoot));
  assert.ok(roots.includes(extraRoot));

  const shortcuts = getWorkspaceRootShortcuts();
  assert.ok(shortcuts.some((s) => s.path === customRoot));
  assert.ok(shortcuts.some((s) => s.path === extraRoot));

  // Nested non-existent path under customRoot succeeds.
  const nestedNew = path.join(customRoot, 'group-a', 'project-1');
  const res1 = await validateWorkspacePath(nestedNew);
  assert.equal(res1.valid, true);
  assert.equal(res1.resolvedPath, nestedNew);

  // Path under extra allowed root succeeds.
  const extraProject = path.join(extraRoot, 'project-2');
  const res2 = await validateWorkspacePath(extraProject);
  assert.equal(res2.valid, true);
  assert.equal(res2.resolvedPath, extraProject);

  // Tilde expands to WORKSPACES_ROOT.
  const tildeProject = await validateWorkspacePath('~/tilde-project');
  assert.equal(tildeProject.valid, true);
  assert.equal(tildeProject.resolvedPath, path.join(customRoot, 'tilde-project'));

  // System directories remain strictly forbidden.
  assert.equal((await validateWorkspacePath('/etc/passwd')).valid, false);
  assert.equal((await validateWorkspacePath('/var/lib/mintcli')).valid, false);
  assert.equal((await validateWorkspacePath('/tmp/escape')).valid, false);

  // Symlink escaping to /etc is rejected.
  const escapeLink = path.join(customRoot, 'etc-link');
  await symlink('/etc', escapeLink);
  assert.equal((await validateWorkspacePath(escapeLink)).valid, false);
});
