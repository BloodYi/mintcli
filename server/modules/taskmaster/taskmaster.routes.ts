/**
 * TASKMASTER API ROUTES
 * ====================
 *
 * This module provides API endpoints for TaskMaster integration including:
 * - .taskmaster folder detection in project directories
 * - MCP server configuration detection
 * - TaskMaster state and metadata management
 */

import path from 'path';

import express from 'express';

import { readErrorMessage } from '@/shared/utils.js';

import { broadcastTaskMasterProjectUpdate } from './taskmaster-broadcast.service.js';
import { registerTaskmasterPrdRoutes } from './taskmaster-prd.routes.js';
import { createTaskmasterProcessService } from './taskmaster-process.service.js';
import { registerTaskmasterTaskRoutes } from './taskmaster-tasks.routes.js';
import type { createTaskmasterService } from './taskmaster.service.js';

type TaskmasterRouterDependencies = {
    fileSystem: typeof import('node:fs');
    fileSystemPromises: typeof import('node:fs/promises');
    /** cross-spawn: task-master and npx are .cmd shims on Windows, which plain spawn cannot start. */
    spawnProcess: typeof import('cross-spawn');
    resolveProjectPathById(projectId: string): string | null;
    taskmasterService: ReturnType<typeof createTaskmasterService>;
};

/** Creates Taskmaster routes around explicit filesystem, process, MCP, and project adapters. */
export function createTaskmasterRouter(dependencies: TaskmasterRouterDependencies): express.Router {
    const fs = dependencies.fileSystem;
    const fsPromises = dependencies.fileSystemPromises;
    const taskmasterService = dependencies.taskmasterService;
    /**
     * Resolve the absolute project directory from a DB-assigned `projectId`.
     *
     * TaskMaster routes used to accept a Claude-encoded folder name (`projectName`)
     * and derive the path from JSONL history. After the projectId migration the
     * only identifier we accept is the primary key of the `projects` table, so
     * every handler calls this helper and 404s when the id is unknown.
     */
    const resolveProjectPathFromId = async (projectId: string) => projectId
        ? dependencies.resolveProjectPathById(projectId)
        : null;
    const { runTaskmasterProcess, checkTaskMasterInstallation } = createTaskmasterProcessService(dependencies.spawnProcess);
    const router = express.Router();

    // API Routes

    /**
     * GET /api/taskmaster/installation-status
     * Check if TaskMaster CLI is installed on the system
     */
    router.get('/installation-status', async (req, res) => {
        try {
            const installationStatus = await checkTaskMasterInstallation();

            // Also check for MCP server configuration
            const mcpStatus = await taskmasterService.detectMcpServer();

            res.json({
                success: true,
                installation: installationStatus,
                mcpServer: mcpStatus,
                isReady: installationStatus.isInstalled && mcpStatus.hasMCPServer
            });
        } catch (error) {
            console.error('Error checking TaskMaster installation:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to check TaskMaster installation status',
                installation: {
                    isInstalled: false,
                    reason: `Server error: ${readErrorMessage(error)}`
                },
                mcpServer: {
                    hasMCPServer: false,
                    reason: `Server error: ${readErrorMessage(error)}`
                },
                isReady: false
            });
        }
    });

    /**
     * GET /api/taskmaster/mcp-status
     * Check whether TaskMaster is configured in the user's Claude MCP settings.
     */
    router.get('/mcp-status', async (_req, res) => {
        try {
            res.json(await taskmasterService.detectMcpServer());
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Unknown error';
            console.error('TaskMaster MCP detection error:', error);
            res.status(500).json({
                error: 'Failed to detect TaskMaster MCP server',
                message
            });
        }
    });

    /**
     * POST /api/taskmaster/init/:projectId
     * Initialize TaskMaster in a project
     */
    router.post('/init/:projectId', async (req, res) => {
        try {
            const { projectId } = req.params;

            const projectPath = await resolveProjectPathFromId(projectId);
            if (!projectPath) {
                return res.status(404).json({
                    error: 'Project not found',
                    message: `Project "${projectId}" does not exist`
                });
            }

            // Check if TaskMaster is already initialized
            const taskMasterPath = path.join(projectPath, '.taskmaster');
            try {
                await fsPromises.access(taskMasterPath, fs.constants.F_OK);
                return res.status(400).json({
                    error: 'TaskMaster already initialized',
                    message: 'TaskMaster is already configured for this project'
                });
            } catch (error) {
                // Directory doesn't exist, we can proceed
            }

            // Run taskmaster init command
            const initProcess = runTaskmasterProcess('npx', ['task-master', 'init'], {
                cwd: projectPath,
                stdio: ['pipe', 'pipe', 'pipe']
            }, ({ code, error, stdout, stderr }) => {
                if (code === 0) {
                    // Broadcast TaskMaster project update via WebSocket. The
                    // WebSocket payload keeps using `projectId` so the frontend
                    // can match notifications against the current selection.
                    broadcastTaskMasterProjectUpdate(projectId, { hasTaskmaster: true, status: 'initialized' });

                    res.json({
                        projectId,
                        projectPath,
                        message: 'TaskMaster initialized successfully',
                        output: stdout,
                        timestamp: new Date().toISOString()
                    });
                } else {
                    console.error('TaskMaster init failed:', stderr);
                    res.status(500).json({
                        error: 'Failed to initialize TaskMaster',
                        message: error?.message || stderr || stdout,
                        code
                    });
                }
            });

            // Send 'yes' responses to automated prompts
            initProcess.stdin?.write('yes\n');
            initProcess.stdin?.end();

        } catch (error) {
            console.error('TaskMaster init error:', error);
            res.status(500).json({
                error: 'Failed to initialize TaskMaster',
                message: readErrorMessage(error)
            });
        }
    });

    registerTaskmasterTaskRoutes(router, { fsPromises, resolveProjectPathFromId, runTaskmasterProcess });
    registerTaskmasterPrdRoutes(router, { fs, fsPromises, resolveProjectPathFromId, runTaskmasterProcess });

    return router;
}
