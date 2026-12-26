import path from 'path';

import type { Router } from 'express';

import type { AnyRecord } from '@/shared/types.js';
import { readErrorMessage } from '@/shared/utils.js';

import { broadcastTaskMasterTasksUpdate } from './taskmaster-broadcast.service.js';
import type { createTaskmasterProcessService } from './taskmaster-process.service.js';

type TaskmasterTaskRouteDependencies = {
    fsPromises: typeof import('node:fs/promises');
    resolveProjectPathFromId(projectId: string): Promise<string | null>;
    runTaskmasterProcess: ReturnType<typeof createTaskmasterProcessService>['runTaskmasterProcess'];
};

function isValidTaskId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 64 && !value.startsWith('-') && /^[a-zA-Z0-9_.-]+$/.test(value);
}

function isSafeOptionValue(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.startsWith('-') && !value.includes('\0');
}

/** Registers the routes for a project's tasks: list, add and update. Used by taskmaster.routes.ts. */
export function registerTaskmasterTaskRoutes(
    router: Router,
    { fsPromises, resolveProjectPathFromId, runTaskmasterProcess }: TaskmasterTaskRouteDependencies,
): void {

    /**
     * GET /api/taskmaster/tasks/:projectId
     * Load actual tasks from .taskmaster/tasks/tasks.json
     *
     * `projectId` is the DB primary key of the project; the folder is resolved via
     * the projects table rather than extracted from Claude JSONL history.
     */
    router.get('/tasks/:projectId', async (req, res) => {
        try {
            const { projectId } = req.params;

            // Get project path via the DB; the legacy JSONL-based resolver is gone.
            const projectPath = await resolveProjectPathFromId(projectId);
            if (!projectPath) {
                return res.status(404).json({
                    error: 'Project not found',
                    message: `Project "${projectId}" does not exist`
                });
            }

            const taskMasterPath = path.join(projectPath, '.taskmaster');
            const tasksFilePath = path.join(taskMasterPath, 'tasks', 'tasks.json');

            // Check if tasks file exists
            try {
                await fsPromises.access(tasksFilePath);
            } catch (error) {
                return res.json({
                    projectId,
                    tasks: [],
                    message: 'No tasks.json file found'
                });
            }

            // Read and parse tasks file
            try {
                const tasksContent = await fsPromises.readFile(tasksFilePath, 'utf8');
                const tasksData = JSON.parse(tasksContent);

                let tasks: AnyRecord[] = [];
                let currentTag = 'master';

                // Handle both tagged and legacy formats
                if (Array.isArray(tasksData)) {
                    // Legacy format
                    tasks = tasksData;
                } else if (tasksData.tasks) {
                    // Simple format with tasks array
                    tasks = tasksData.tasks;
                } else {
                    // Tagged format - get tasks from current tag or master
                    if (tasksData[currentTag] && tasksData[currentTag].tasks) {
                        tasks = tasksData[currentTag].tasks;
                    } else if (tasksData.master && tasksData.master.tasks) {
                        tasks = tasksData.master.tasks;
                    } else {
                        // Get tasks from first available tag
                        const firstTag = Object.keys(tasksData).find(key =>
                            tasksData[key].tasks && Array.isArray(tasksData[key].tasks)
                        );
                        if (firstTag) {
                            tasks = tasksData[firstTag].tasks;
                            currentTag = firstTag;
                        }
                    }
                }

                // Transform tasks to ensure all have required fields
                const transformedTasks = tasks.map(task => ({
                    id: task.id,
                    title: task.title || 'Untitled Task',
                    description: task.description || '',
                    status: task.status || 'pending',
                    priority: task.priority || 'medium',
                    dependencies: task.dependencies || [],
                    createdAt: task.createdAt || task.created || new Date().toISOString(),
                    updatedAt: task.updatedAt || task.updated || new Date().toISOString(),
                    details: task.details || '',
                    testStrategy: task.testStrategy || task.test_strategy || '',
                    subtasks: task.subtasks || []
                }));

                res.json({
                    projectId,
                    projectPath,
                    tasks: transformedTasks,
                    currentTag,
                    totalTasks: transformedTasks.length,
                    tasksByStatus: {
                        pending: transformedTasks.filter(t => t.status === 'pending').length,
                        'in-progress': transformedTasks.filter(t => t.status === 'in-progress').length,
                        done: transformedTasks.filter(t => t.status === 'done').length,
                        review: transformedTasks.filter(t => t.status === 'review').length,
                        deferred: transformedTasks.filter(t => t.status === 'deferred').length,
                        cancelled: transformedTasks.filter(t => t.status === 'cancelled').length
                    },
                    timestamp: new Date().toISOString()
                });

            } catch (parseError) {
                console.error('Failed to parse tasks.json:', parseError);
                return res.status(500).json({
                    error: 'Failed to parse tasks file',
                    message: readErrorMessage(parseError)
                });
            }

        } catch (error) {
            console.error('TaskMaster tasks loading error:', error);
            res.status(500).json({
                error: 'Failed to load TaskMaster tasks',
                message: readErrorMessage(error)
            });
        }
    });

    /**
     * POST /api/taskmaster/add-task/:projectId
     * Add a new task to the project
     */
    router.post('/add-task/:projectId', async (req, res) => {
        try {
            const { projectId } = req.params;
            const { prompt, title, description, priority = 'medium', dependencies } = req.body;

            if (!prompt && (!title || !description)) {
                return res.status(400).json({
                    error: 'Missing required parameters',
                    message: 'Either "prompt" or both "title" and "description" are required'
                });
            }

            if (priority !== undefined && !isSafeOptionValue(String(priority))) {
                return res.status(400).json({
                    error: 'Invalid priority',
                    message: 'Invalid priority value'
                });
            }

            if (dependencies !== undefined && !isSafeOptionValue(String(dependencies))) {
                return res.status(400).json({
                    error: 'Invalid dependencies',
                    message: 'Invalid dependencies value'
                });
            }

            const projectPath = await resolveProjectPathFromId(projectId);
            if (!projectPath) {
                return res.status(404).json({
                    error: 'Project not found',
                    message: `Project "${projectId}" does not exist`
                });
            }

            // Build the task-master add-task command
            const args = ['task-master-ai', 'add-task'];

            if (prompt) {
                args.push(`--prompt=${String(prompt)}`);
                args.push('--research'); // Use research for AI-generated tasks
            } else {
                args.push(`--prompt=Create a task titled "${title}" with description: ${description}`);
            }

            if (priority) {
                args.push(`--priority=${String(priority)}`);
            }

            if (dependencies) {
                args.push(`--dependencies=${String(dependencies)}`);
            }

            // Run task-master add-task command
            const addTaskProcess = runTaskmasterProcess('npx', args, {
                cwd: projectPath,
                stdio: ['pipe', 'pipe', 'pipe']
            }, ({ code, error, stdout, stderr }) => {
                console.log('Add task process completed with code:', code);
                console.log('Stdout:', stdout);
                console.log('Stderr:', stderr);

                if (code === 0) {
                    // Broadcast task update via WebSocket using the projectId so
                    // clients subscribed to this project get notified immediately.
                    broadcastTaskMasterTasksUpdate(projectId);

                    res.json({
                        projectId,
                        projectPath,
                        message: 'Task added successfully',
                        output: stdout,
                        timestamp: new Date().toISOString()
                    });
                } else {
                    console.error('Add task failed:', stderr);
                    res.status(500).json({
                        error: 'Failed to add task',
                        message: error?.message || stderr || stdout,
                        code
                    });
                }
            });

            addTaskProcess.stdin?.end();

        } catch (error) {
            console.error('Add task error:', error);
            res.status(500).json({
                error: 'Failed to add task',
                message: readErrorMessage(error)
            });
        }
    });

    /**
     * PUT /api/taskmaster/update-task/:projectId/:taskId
     * Update a specific task using TaskMaster CLI
     */
    router.put('/update-task/:projectId/:taskId', async (req, res) => {
        try {
            const { projectId, taskId } = req.params;
            const { title, description, status, priority, details } = req.body;

            if (!isValidTaskId(taskId)) {
                return res.status(400).json({
                    error: 'Invalid taskId',
                    message: 'Task ID must contain only alphanumeric characters, dots, underscores, or dashes'
                });
            }

            if (status !== undefined && !isSafeOptionValue(String(status))) {
                return res.status(400).json({
                    error: 'Invalid status',
                    message: 'Invalid task status value'
                });
            }

            if (priority !== undefined && !isSafeOptionValue(String(priority))) {
                return res.status(400).json({
                    error: 'Invalid priority',
                    message: 'Invalid priority value'
                });
            }

            const projectPath = await resolveProjectPathFromId(projectId);
            if (!projectPath) {
                return res.status(404).json({
                    error: 'Project not found',
                    message: `Project "${projectId}" does not exist`
                });
            }

            // If only updating status, use set-status command
            if (status && Object.keys(req.body).length === 1) {
                const setStatusProcess = runTaskmasterProcess('npx', ['task-master-ai', 'set-status', `--id=${taskId}`, `--status=${status}`], {
                    cwd: projectPath,
                    stdio: ['pipe', 'pipe', 'pipe']
                }, ({ code, error, stdout, stderr }) => {
                    if (code === 0) {
                        // Broadcast task update via WebSocket
                        broadcastTaskMasterTasksUpdate(projectId);

                        res.json({
                            projectId,
                            projectPath,
                            taskId,
                            message: 'Task status updated successfully',
                            output: stdout,
                            timestamp: new Date().toISOString()
                        });
                    } else {
                        console.error('Set task status failed:', stderr);
                        res.status(500).json({
                            error: 'Failed to update task status',
                            message: error?.message || stderr || stdout,
                            code
                        });
                    }
                });

                setStatusProcess.stdin?.end();
            } else {
                // For other updates, use update-task command with a prompt describing the changes
                const updates = [];
                if (title) updates.push(`title: "${title}"`);
                if (description) updates.push(`description: "${description}"`);
                if (priority) updates.push(`priority: "${priority}"`);
                if (details) updates.push(`details: "${details}"`);

                const prompt = `Update task with the following changes: ${updates.join(', ')}`;

                const updateProcess = runTaskmasterProcess('npx', ['task-master-ai', 'update-task', `--id=${taskId}`, `--prompt=${prompt}`], {
                    cwd: projectPath,
                    stdio: ['pipe', 'pipe', 'pipe']
                }, ({ code, error, stdout, stderr }) => {
                    if (code === 0) {
                        // Broadcast task update via WebSocket
                        broadcastTaskMasterTasksUpdate(projectId);

                        res.json({
                            projectId,
                            projectPath,
                            taskId,
                            message: 'Task updated successfully',
                            output: stdout,
                            timestamp: new Date().toISOString()
                        });
                    } else {
                        console.error('Update task failed:', stderr);
                        res.status(500).json({
                            error: 'Failed to update task',
                            message: error?.message || stderr || stdout,
                            code
                        });
                    }
                });

                updateProcess.stdin?.end();
            }

        } catch (error) {
            console.error('Update task error:', error);
            res.status(500).json({
                error: 'Failed to update task',
                message: readErrorMessage(error)
            });
        }
    });

}
