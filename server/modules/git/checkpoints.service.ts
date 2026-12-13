import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const prefix = 'refs/mintcli/checkpoints/';

/** Used by git routes. Store tracked edits in private refs without changing HEAD or the user's stash. */
export async function checkpoint(cwd: string, action: string, id?: string) {
  const git = async (...args: string[]) => (await execute('git', args, { cwd, timeout: 30000 })).stdout.trim();
  if (await git('rev-parse', '--show-prefix')) throw new Error('请从 Git 仓库根目录创建检查点');
  if (action === 'save') {
    const hash = await git('stash', 'create', 'mintcli checkpoint');
    if (!hash) throw new Error('没有已跟踪的修改');
    await git('update-ref', prefix + randomUUID(), hash);
  } else if (action === 'restore' || action === 'diff') {
    if (!id || !/^[0-9a-f-]{36}$/.test(id)) throw new Error('无效检查点');
    const ref = prefix + id;
    if (action === 'diff') return { diff: await git('diff', '--stat', ref + '^1', ref) };
    if (
      (await git('status', '--porcelain')) ||
      (await git('rev-parse', 'HEAD')) !== (await git('rev-parse', ref + '^1'))
    ) {
      throw new Error('请先保存当前更改并切换到检查点的原始提交');
    }
    await git('stash', 'apply', '--index', ref);
  } else if (action !== 'list') throw new Error('无效操作');
  const lines = await git(
    'for-each-ref',
    '--count=100',
    '--sort=-creatordate',
    '--format=%(refname) %(creatordate:iso-strict) %(objectname:short)',
    prefix,
  );
  return {
    entries: lines
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [ref, time, hash] = line.split(' ');
        return { id: ref.slice(prefix.length), time, hash };
      }),
  };
}
