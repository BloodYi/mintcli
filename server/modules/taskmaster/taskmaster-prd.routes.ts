import path from 'path';

import type { Router } from 'express';

import { readErrorMessage } from '@/shared/utils.js';

import { getPrdTemplates } from './prd-templates.service.js';
import { broadcastTaskMasterTasksUpdate } from './taskmaster-broadcast.service.js';
import type { createTaskmasterProcessService } from './taskmaster-process.service.js';

type TaskmasterPrdRouteDependencies = {
    fs: typeof import('node:fs');
    fsPromises: typeof import('node:fs/promises');
    resolveProjectPathFromId(projectId: string): Promise<string | null>;
    runTaskmasterProcess: ReturnType<typeof createTaskmasterProcessService>['runTaskmasterProcess'];
};

const PRD_FILENAME_PATTERN = /^[a-zA-Z0-9_.\- ]+\.(txt|md)$/i;

function isValidPrdFileName(fileName: unknown): fileName is string {
    return (
        typeof fileName === 'string' &&
        fileName.length > 0 &&
        fileName.length <= 255 &&
        !fileName.startsWith('.') &&
        !fileName.includes('..') &&
        !fileName.includes('/') &&
        !fileName.includes('\\') &&
        !fileName.includes('\0') &&
        PRD_FILENAME_PATTERN.test(fileName)
    );
}

/** Registers the routes for a project's requirement documents: list, read, write, turn into tasks, and start from a template. Used by taskmaster.routes.ts. */
export function registerTaskmasterPrdRoutes(
    router: Router,
    { fs, fsPromises, resolveProjectPathFromId, runTaskmasterProcess }: TaskmasterPrdRouteDependencies,
): void {

    async function resolveSafePrdFilePath(projectPath: string, fileName: string): Promise<{ docsDir: string; filePath: string } | null> {
        if (!isValidPrdFileName(fileName)) {
            return null;
        }
        const docsDir = path.resolve(projectPath, '.taskmaster', 'docs');
        const filePath = path.resolve(docsDir, fileName);
        const relativePath = path.relative(docsDir, filePath);
        if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
            return null;
        }
        if (typeof fsPromises?.lstat === 'function') {
            try {
                const docsStat = await fsPromises.lstat(docsDir);
                if (docsStat.isSymbolicLink()) {
                    return null;
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
                    return null;
                }
            }
            try {
                const targetStat = await fsPromises.lstat(filePath);
                if (targetStat.isSymbolicLink()) {
                    return null;
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
                    return null;
                }
            }
        }
        return { docsDir, filePath };
    }

    /**
     * GET /api/taskmaster/prd/:projectId
     * List all PRD files in the project's .taskmaster/docs directory
     */
    router.get('/prd/:projectId', async (req, res) => {
        try {
            const { projectId } = req.params;

            // projectId → projectPath lookup through the DB (post-migration).
            const projectPath = await resolveProjectPathFromId(projectId);
            if (!projectPath) {
                return res.status(404).json({
                    error: 'Project not found',
                    message: `Project "${projectId}" does not exist`
                });
            }

            const docsPath = path.join(projectPath, '.taskmaster', 'docs');

            // Check if docs directory exists
            try {
                await fsPromises.access(docsPath, fs.constants.R_OK);
            } catch (error) {
                return res.json({
                    projectId,
                    prdFiles: [],
                    message: 'No .taskmaster/docs directory found'
                });
            }

            // Read directory and filter for PRD files
            try {
                const files = await fsPromises.readdir(docsPath);
                const prdFiles = [];

                for (const file of files) {
                    const filePath = path.join(docsPath, file);
                    const stats = await fsPromises.stat(filePath);

                    if (stats.isFile() && (file.endsWith('.txt') || file.endsWith('.md'))) {
                        prdFiles.push({
                            name: file,
                            path: path.relative(projectPath, filePath),
                            size: stats.size,
                            modified: stats.mtime.toISOString(),
                            created: stats.birthtime.toISOString()
                        });
                    }
                }

                res.json({
                    projectId,
                    projectPath,
                    prdFiles: prdFiles.sort((a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime()),
                    timestamp: new Date().toISOString()
                });

            } catch (readError) {
                console.error('Error reading docs directory:', readError);
                return res.status(500).json({
                    error: 'Failed to read PRD files',
                    message: readErrorMessage(readError)
                });
            }

        } catch (error) {
            console.error('PRD list error:', error);
            res.status(500).json({
                error: 'Failed to list PRD files',
                message: readErrorMessage(error)
            });
        }
    });

    /**
     * POST /api/taskmaster/prd/:projectId
     * Create or update a PRD file in the project's .taskmaster/docs directory
     */
    router.post('/prd/:projectId', async (req, res) => {
        try {
            const { projectId } = req.params;
            const { fileName, content } = req.body;

            if (typeof fileName !== 'string' || typeof content !== 'string' || !fileName || !content) {
                return res.status(400).json({
                    error: 'Missing required fields',
                    message: 'fileName and content are required'
                });
            }

            if (!isValidPrdFileName(fileName)) {
                return res.status(400).json({
                    error: 'Invalid filename',
                    message: 'Filename must end with .txt or .md and contain only alphanumeric characters, spaces, single dots, underscores, and dashes'
                });
            }

            // Resolve the project folder through the DB using the projectId param.
            const projectPath = await resolveProjectPathFromId(projectId);
            if (!projectPath) {
                return res.status(404).json({
                    error: 'Project not found',
                    message: `Project "${projectId}" does not exist`
                });
            }

            const safePrd = await resolveSafePrdFilePath(projectPath, fileName);
            if (!safePrd) {
                return res.status(400).json({
                    error: 'Invalid filename',
                    message: 'PRD file path must resolve to a regular file inside .taskmaster/docs'
                });
            }
            const { docsDir: docsPath, filePath } = safePrd;

            // Ensure docs directory exists
            try {
                await fsPromises.mkdir(docsPath, { recursive: true });
            } catch (error) {
                console.error('Failed to create docs directory:', error);
                return res.status(500).json({
                    error: 'Failed to create directory',
                    message: readErrorMessage(error)
                });
            }

            // Write the PRD file
            try {
                await fsPromises.writeFile(filePath, content, 'utf8');

                // Get file stats
                const stats = await fsPromises.stat(filePath);

                res.json({
                    projectId,
                    projectPath,
                    fileName,
                    filePath: path.relative(projectPath, filePath),
                    size: stats.size,
                    created: stats.birthtime.toISOString(),
                    modified: stats.mtime.toISOString(),
                    message: 'PRD file saved successfully',
                    timestamp: new Date().toISOString()
                });

            } catch (writeError) {
                console.error('Failed to write PRD file:', writeError);
                return res.status(500).json({
                    error: 'Failed to write PRD file',
                    message: readErrorMessage(writeError)
                });
            }

        } catch (error) {
            console.error('PRD create/update error:', error);
            res.status(500).json({
                error: 'Failed to create/update PRD file',
                message: readErrorMessage(error)
            });
        }
    });

    /**
     * GET /api/taskmaster/prd/:projectId/:fileName
     * Get content of a specific PRD file
     */
    router.get('/prd/:projectId/:fileName', async (req, res) => {
        try {
            const { projectId, fileName } = req.params;

            if (!isValidPrdFileName(fileName)) {
                return res.status(400).json({
                    error: 'Invalid filename',
                    message: 'Filename must end with .txt or .md and contain no path traversal sequences'
                });
            }

            const projectPath = await resolveProjectPathFromId(projectId);
            if (!projectPath) {
                return res.status(404).json({
                    error: 'Project not found',
                    message: `Project "${projectId}" does not exist`
                });
            }

            const safePrd = await resolveSafePrdFilePath(projectPath, fileName);
            if (!safePrd) {
                return res.status(400).json({
                    error: 'Invalid filename',
                    message: 'PRD file path must resolve to a regular file inside .taskmaster/docs'
                });
            }
            const { filePath } = safePrd;

            // Check if file exists
            try {
                await fsPromises.access(filePath, fs.constants.R_OK);
            } catch (error) {
                return res.status(404).json({
                    error: 'PRD file not found',
                    message: `File "${fileName}" does not exist`
                });
            }

            // Read file content
            try {
                const content = await fsPromises.readFile(filePath, 'utf8');
                const stats = await fsPromises.stat(filePath);

                res.json({
                    projectId,
                    projectPath,
                    fileName,
                    filePath: path.relative(projectPath, filePath),
                    content,
                    size: stats.size,
                    created: stats.birthtime.toISOString(),
                    modified: stats.mtime.toISOString(),
                    timestamp: new Date().toISOString()
                });

            } catch (readError) {
                console.error('Failed to read PRD file:', readError);
                return res.status(500).json({
                    error: 'Failed to read PRD file',
                    message: readErrorMessage(readError)
                });
            }

        } catch (error) {
            console.error('PRD read error:', error);
            res.status(500).json({
                error: 'Failed to read PRD file',
                message: readErrorMessage(error)
            });
        }
    });

    /**
     * POST /api/taskmaster/parse-prd/:projectId
     * Parse a PRD file to generate tasks
     */
    router.post('/parse-prd/:projectId', async (req, res) => {
        try {
            const { projectId } = req.params;
            const { fileName = 'prd.txt', numTasks, append = false } = req.body;

            if (!isValidPrdFileName(fileName)) {
                return res.status(400).json({
                    error: 'Invalid filename',
                    message: 'Filename must end with .txt or .md and contain no path traversal sequences'
                });
            }

            let parsedNumTasks = null;
            if (numTasks !== undefined && numTasks !== null && numTasks !== '') {
                const numericTasks = Number(numTasks);
                if (!Number.isInteger(numericTasks) || numericTasks < 1 || numericTasks > 200) {
                    return res.status(400).json({
                        error: 'Invalid numTasks',
                        message: 'numTasks must be an integer between 1 and 200'
                    });
                }
                parsedNumTasks = numericTasks;
            }

            const projectPath = await resolveProjectPathFromId(projectId);
            if (!projectPath) {
                return res.status(404).json({
                    error: 'Project not found',
                    message: `Project "${projectId}" does not exist`
                });
            }

            const safePrd = await resolveSafePrdFilePath(projectPath, fileName);
            if (!safePrd) {
                return res.status(400).json({
                    error: 'Invalid filename',
                    message: 'PRD file path must resolve to a regular file inside .taskmaster/docs'
                });
            }
            const { filePath: prdPath } = safePrd;

            // Check if PRD file exists
            try {
                await fsPromises.access(prdPath, fs.constants.F_OK);
            } catch (error) {
                return res.status(404).json({
                    error: 'PRD file not found',
                    message: `File "${fileName}" does not exist in .taskmaster/docs/`
                });
            }

            // Build the command args
            const args = ['task-master-ai', 'parse-prd', prdPath];

            if (parsedNumTasks !== null) {
                args.push(`--num-tasks=${parsedNumTasks}`);
            }

            if (append) {
                args.push('--append');
            }

            args.push('--research'); // Use research for better PRD parsing

            // Run task-master parse-prd command
            const parsePRDProcess = runTaskmasterProcess('npx', args, {
                cwd: projectPath,
                stdio: ['pipe', 'pipe', 'pipe']
            }, ({ code, error, stdout, stderr }) => {
                if (code === 0) {
                    // Broadcast task update via WebSocket
                    broadcastTaskMasterTasksUpdate(projectId);

                    res.json({
                        projectId,
                        projectPath,
                        prdFile: fileName,
                        message: 'PRD parsed and tasks generated successfully',
                        output: stdout,
                        timestamp: new Date().toISOString()
                    });
                } else {
                    console.error('Parse PRD failed:', stderr);
                    res.status(500).json({
                        error: 'Failed to parse PRD',
                        message: error?.message || stderr || stdout,
                        code
                    });
                }
            });

            parsePRDProcess.stdin?.end();

        } catch (error) {
            console.error('Parse PRD error:', error);
            res.status(500).json({
                error: 'Failed to parse PRD',
                message: readErrorMessage(error)
            });
        }
    });

    /**
     * GET /api/taskmaster/prd-templates
     * Get available PRD templates
     */
    router.get('/prd-templates', (_req, res) => {
        res.json({
            templates: getPrdTemplates(),
            timestamp: new Date().toISOString()
        });
    });

    /**
     * POST /api/taskmaster/apply-template/:projectId
     * Apply a PRD template to create a new PRD file
     */
    router.post('/apply-template/:projectId', async (req, res) => {
        try {
            const { projectId } = req.params;
            const { templateId, fileName = 'prd.txt', customizations = {} } = req.body;

            if (!templateId) {
                return res.status(400).json({
                    error: 'Missing required parameter',
                    message: 'templateId is required'
                });
            }

            if (!isValidPrdFileName(fileName)) {
                return res.status(400).json({
                    error: 'Invalid filename',
                    message: 'Filename must end with .txt or .md and contain no path traversal sequences'
                });
            }

            const projectPath = await resolveProjectPathFromId(projectId);
            if (!projectPath) {
                return res.status(404).json({
                    error: 'Project not found',
                    message: `Project "${projectId}" does not exist`
                });
            }

            const safePrd = await resolveSafePrdFilePath(projectPath, fileName);
            if (!safePrd) {
                return res.status(400).json({
                    error: 'Invalid filename',
                    message: 'PRD file path must resolve to a regular file inside .taskmaster/docs'
                });
            }

            const template = getPrdTemplates().find(t => t.id === templateId);

            if (!template) {
                return res.status(404).json({
                    error: 'Template not found',
                    message: `Template "${templateId}" does not exist`
                });
            }

            // Apply customizations to template content
            let content = template.content;

            // Replace placeholders with customizations
            if (customizations && typeof customizations === 'object') {
                for (const [key, value] of Object.entries(customizations)) {
                    const placeholder = `[${key}]`;
                    const escapedPlaceholder = placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const replacementValue = String(value ?? '');
                    content = content.replace(new RegExp(escapedPlaceholder, 'g'), () => replacementValue);
                }
            }

            // Ensure .taskmaster/docs directory exists
            const { docsDir, filePath } = safePrd;
            try {
                await fsPromises.mkdir(docsDir, { recursive: true });
            } catch (error) {
                console.error('Failed to create docs directory:', error);
            }

            // Write the template content to the file
            try {
                await fsPromises.writeFile(filePath, content, 'utf8');

                res.json({
                    projectId,
                    projectPath,
                    templateId,
                    templateName: template.name,
                    fileName,
                    filePath: filePath,
                    message: 'PRD template applied successfully',
                    timestamp: new Date().toISOString()
                });

            } catch (writeError) {
                console.error('Failed to write PRD template:', writeError);
                return res.status(500).json({
                    error: 'Failed to write PRD template',
                    message: readErrorMessage(writeError)
                });
            }

        } catch (error) {
            console.error('Apply template error:', error);
            res.status(500).json({
                error: 'Failed to apply PRD template',
                message: readErrorMessage(error)
            });
        }
    });
}
