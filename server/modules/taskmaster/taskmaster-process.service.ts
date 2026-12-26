import type { ChildProcess, SpawnOptions } from 'node:child_process';

type TaskmasterProcessResult = {
    code: number | null;
    error: (Error & { code?: string }) | null;
    stdout: string;
    stderr: string;
};

type TaskmasterInstallation = {
    isInstalled: boolean;
    installPath: string | null;
    version: string | null;
    reason: string | null;
};

const TASKMASTER_PROCESS_TIMEOUT_MS = 120_000;
const TASKMASTER_PROCESS_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

/**
 * Creates what runs the TaskMaster CLI: with a time limit, a limit on its
 * output, and one answer however it ends. Used by taskmaster.routes.ts.
 */
export function createTaskmasterProcessService(spawn: typeof import('cross-spawn')) {

    function runTaskmasterProcess(
        command: string,
        args: string[],
        options: SpawnOptions,
        onComplete: (result: TaskmasterProcessResult) => void,
        timeoutMs = TASKMASTER_PROCESS_TIMEOUT_MS,
    ): ChildProcess {
        const child = spawn(command, args, options);
        let stdout = '';
        let stderr = '';
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;

        const killChild = () => {
            if (typeof child?.kill === 'function') {
                try {
                    child.kill('SIGKILL');
                } catch {
                    // Ignore kill errors when process already exited.
                }
            }
        };

        const timeoutHandle = setTimeout(() => {
            killChild();
            settle(null, new Error(`TaskMaster command timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timeoutHandle.unref?.();

        const settle = (code: number | null, error: TaskmasterProcessResult['error'] = null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutHandle);
            onComplete({ code, error, stdout, stderr });
        };

        child.stdout?.on('data', (data: Buffer | string) => {
            const chunk = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
            stdoutBytes += chunk.length;
            if (stdoutBytes > TASKMASTER_PROCESS_MAX_BUFFER_BYTES) {
                killChild();
                settle(null, new Error('TaskMaster command stdout exceeded maxBuffer'));
                return;
            }
            stdout += chunk.toString();
        });
        child.stderr?.on('data', (data: Buffer | string) => {
            const chunk = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
            stderrBytes += chunk.length;
            if (stderrBytes > TASKMASTER_PROCESS_MAX_BUFFER_BYTES) {
                killChild();
                settle(null, new Error('TaskMaster command stderr exceeded maxBuffer'));
                return;
            }
            stderr += chunk.toString();
        });

        child.once('error', (error) => settle(null, error));
        child.once('close', (code) => settle(code));
        return child;
    }

    /**
     * Check if TaskMaster CLI is installed globally without invoking a shell.
     */
    async function checkTaskMasterInstallation(): Promise<TaskmasterInstallation> {
        return new Promise((resolve) => {
            runTaskmasterProcess(
                'task-master',
                ['--version'],
                { stdio: ['ignore', 'pipe', 'pipe'] },
                ({ code, error, stdout }) => {
                    if (code === 0) {
                        resolve({
                            isInstalled: true,
                            installPath: 'task-master',
                            version: stdout.trim() || 'unknown',
                            reason: null
                        });
                        return;
                    }
                    resolve({
                        isInstalled: false,
                        installPath: null,
                        version: null,
                        reason: error && error.code !== 'ENOENT'
                            ? `Error checking installation: ${error.message}`
                            : 'TaskMaster CLI not found in PATH'
                    });
                },
                5_000,
            );
        });
    }

    return { runTaskmasterProcess, checkTaskMasterInstallation };
}
