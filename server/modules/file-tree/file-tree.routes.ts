import path from 'node:path';
import { pipeline } from 'node:stream';

import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import type {
  FileTreeLogger,
  FileTreeServices,
  FileTreeUploadedFile,
} from '@/shared/types.js';
import {
  buildAttachmentDisposition,
  getImagePreviewEtag,
  isClientAbortError,
  matchesIfNoneMatch,
  normalizePreviewWidth,
  tryBuildImagePreview,
} from '@/shared/index.js';
import { AppError } from '@/shared/utils.js';

const ACTIVE_DOCUMENT_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.xml',
  '.mhtml',
  '.swf',
]);

const ACTIVE_DOCUMENT_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/xml',
  'text/xml',
  'multipart/related',
  'application/x-shockwave-flash',
]);

function shouldForceAttachmentDownload(filePath: string, contentType: string): boolean {
  if (filePath.startsWith('/mnt/data/')) {
    return true;
  }
  const normalizedMime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (ACTIVE_DOCUMENT_MIME_TYPES.has(normalizedMime)) {
    return true;
  }
  const extension = path.extname(filePath).toLowerCase();
  return ACTIVE_DOCUMENT_EXTENSIONS.has(extension);
}

type FileTreeUploadLimits = {
  maximumFileSizeMegabytes: number;
  maximumFileCount: number;
};

type UploadedRequest = Request & {
  files?: Express.Multer.File[];
};

function readBody(request: Request): Record<string, unknown> {
  return typeof request.body === 'object' && request.body !== null
    ? request.body as Record<string, unknown>
    : {};
}

function readRequiredString(value: unknown, fieldName: string, message?: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(message ?? `${fieldName} is required`, {
      code: 'INVALID_FILE_TREE_REQUEST',
      statusCode: 400,
    });
  }
  return value;
}

function readOptionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readProjectId(request: Request): string {
  return readRequiredString(request.params.projectId, 'projectId');
}

function readEntryType(value: unknown): 'file' | 'directory' {
  if (value !== 'file' && value !== 'directory') {
    throw new AppError('Type must be "file" or "directory"', {
      code: 'INVALID_FILE_TREE_ENTRY_TYPE',
      statusCode: 400,
    });
  }
  return value;
}

function readRelativePaths(value: unknown): string[] {
  if (typeof value !== 'string' || !value) {
    return [];
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

function readRequestedFileCount(value: unknown, fallbackCount: number): number {
  const parsedCount = typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : fallbackCount;
}

function normalizeUploadedFiles(request: UploadedRequest): FileTreeUploadedFile[] {
  return Array.isArray(request.files)
    ? request.files.map((file) => ({
        originalName: file.originalname,
        temporaryPath: file.path,
        size: file.size,
        mimeType: file.mimetype,
      }))
    : [];
}

function createRouteHandler(
  operation: (request: Request, response: Response) => void | Promise<void>,
  logger: FileTreeLogger,
): RequestHandler {
  return async (request, response) => {
    try {
      await operation(request, response);
    } catch (error) {
      // The client may already be gone (e.g. it aborted while the file was opening);
      // there is nobody left to answer and writing would throw again.
      if (response.headersSent || response.destroyed) {
        if (!response.writableEnded) response.destroy();
        return;
      }
      if (error instanceof AppError) {
        response.status(error.statusCode).json({ error: error.message });
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      logger.error('File Tree API error', error);
      response.status(500).json({ error: message });
    }
  };
}

/**
 * Builds the File Tree HTTP router for the server composition root and route tests.
 * Paths are relative to the module's `/api/file-tree` mount point so the
 * complete HTTP surface has one feature-owned namespace.
 */
export function createFileTreeRouter(
  services: FileTreeServices,
  uploadFilesMiddleware: RequestHandler,
  uploadLimits: FileTreeUploadLimits,
  logger: FileTreeLogger,
): express.Router {
  const router = express.Router();

  router.get('/browse-filesystem', createRouteHandler(async (request, response) => {
    response.json(await services.browseWorkspace(readOptionalString(request.query.path)));
  }, logger));

  router.post('/create-folder', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    const folderPath = readRequiredString(body.path, 'path', 'Path is required');
    response.json(await services.createWorkspaceFolder(folderPath));
  }, logger));

  router.get('/projects/:projectId/file', createRouteHandler(async (request, response) => {
    const filePath = readRequiredString(request.query.filePath, 'filePath', 'Invalid file path');
    response.json(await services.readTextFile(readProjectId(request), filePath));
  }, logger));

  const handleReadFileContent = createRouteHandler(async (request, response) => {
    const filePath = readRequiredString(request.query.path, 'path', 'Invalid file path');
    const forceDownload = request.query.download === '1' || request.query.download === 'true';
    const wantPreview = !forceDownload && (request.query.preview === '1' || request.query.preview === 'true');

    if (services.resolveContentFile) {
      const resolved = await services.resolveContentFile(readProjectId(request), filePath);
      if (response.destroyed) {
        return;
      }

      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      response.setHeader('Cache-Control', 'private, no-cache');

      if (forceDownload || shouldForceAttachmentDownload(filePath, resolved.contentType)) {
        response.setHeader('Content-Disposition', buildAttachmentDisposition(path.basename(filePath)));
      }

      if (wantPreview) {
        const previewWidth = normalizePreviewWidth(request.query.w);
        const previewEtag = getImagePreviewEtag({
          contentType: resolved.contentType,
          size: resolved.size,
          mtimeMs: resolved.mtimeMs,
          maxWidth: previewWidth,
        });
        if (previewEtag) {
          response.setHeader('ETag', previewEtag);
          response.setHeader('Last-Modified', new Date(resolved.mtimeMs).toUTCString());
          if (matchesIfNoneMatch(request.headers['if-none-match'], previewEtag)) {
            response.status(304).end();
            return;
          }
          const preview = await tryBuildImagePreview({
            filePath: resolved.filePath,
            contentType: resolved.contentType,
            size: resolved.size,
            mtimeMs: resolved.mtimeMs,
            maxWidth: previewWidth,
          });
          if (preview) {
            if (response.destroyed) {
              return;
            }
            response.setHeader('Content-Type', preview.contentType);
            response.setHeader('Content-Length', String(preview.buffer.length));
            if (request.method === 'HEAD') {
              response.status(200).end();
              return;
            }
            response.status(200).end(preview.buffer);
            return;
          }
        }
      }

      response.setHeader('Content-Type', resolved.contentType);
      await new Promise<void>((resolve) => {
        response.sendFile(
          resolved.filePath,
          { dotfiles: 'allow', acceptRanges: true, cacheControl: false, etag: true, lastModified: true },
          (error) => {
            if (error && !isClientAbortError(error, request, response)) {
              logger.error('Error streaming File Tree content', error);
              if (!response.headersSent) {
                response.status(500).json({ error: 'Error reading file' });
              } else if (!response.writableEnded) {
                response.destroy();
              }
            }
            resolve();
          },
        );
      });
      return;
    }

    const file = await services.openFile(readProjectId(request), filePath);
    // pipeline() throws synchronously into a destroyed response and would never
    // take ownership of the stream, leaking its file descriptor.
    if (response.destroyed) {
      file.stream.destroy();
      return;
    }
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    if (forceDownload || shouldForceAttachmentDownload(filePath, file.contentType)) {
      response.setHeader('Content-Disposition', buildAttachmentDisposition(path.basename(filePath)));
    }
    response.setHeader('Content-Type', file.contentType);
    if (request.method === 'HEAD') {
      file.stream.destroy();
      response.status(200).end();
      return;
    }
    await new Promise<void>((resolve) => {
      pipeline(file.stream, response, (error) => {
        if (error && (error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          logger.error('Error streaming File Tree content', error);
          if (!response.headersSent) {
            response.status(500).json({ error: 'Error reading file' });
          } else if (!response.writableEnded) {
            response.destroy();
          }
        }
        resolve();
      });
    });
  }, logger);

  router.get('/projects/:projectId/files/content', handleReadFileContent);
  router.head('/projects/:projectId/files/content', handleReadFileContent);

  router.put('/projects/:projectId/file', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    const filePath = readRequiredString(body.filePath, 'filePath', 'Invalid file path');
    if (body.content === undefined) {
      throw new AppError('Content is required', {
        code: 'FILE_CONTENT_REQUIRED',
        statusCode: 400,
      });
    }
    if (typeof body.content !== 'string') {
      throw new AppError('Content must be a string', {
        code: 'INVALID_FILE_CONTENT',
        statusCode: 400,
      });
    }
    response.json(await services.saveTextFile(readProjectId(request), filePath, body.content));
  }, logger));

  router.get('/projects/:projectId/files', createRouteHandler(async (request, response) => {
    const projectId = readProjectId(request);
    const respectGitignore = request.query.respectGitignore === 'true';
    const { directory, match, namesOnly } = request.query;
    if ((directory !== undefined && (typeof directory !== 'string' || !directory || directory.includes('\0')))
      || (namesOnly !== undefined && namesOnly !== 'true')
      || (match !== undefined && (typeof match !== 'string' || !match.trim() || match.includes('\0') || match.length > 1024))
      || (directory !== undefined && (match !== undefined || namesOnly !== undefined))) {
      throw new AppError('Invalid file listing options', { statusCode: 400, code: 'INVALID_FILE_TREE_REQUEST' });
    }

    response.setHeader('Cache-Control', 'private, no-store');
    if (namesOnly || match !== undefined) {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      response.once('close', cancel);
      try {
        const result = await services.findProjectFiles(projectId, {
          respectGitignore, query: match ?? '', namesOnly: namesOnly === 'true', signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (result.truncated) response.setHeader('X-File-Tree-Truncated', 'true');
        response.json(result.nodes);
      } finally {
        response.off('close', cancel);
      }
      return;
    }

    response.json(await services.listProjectFiles(projectId, {
      respectGitignore, ...(directory !== undefined ? { directory } : {}),
    }));
  }, logger));

  router.get('/projects/:projectId/search-content', createRouteHandler(async (request, response) => {
    if (!services.searchProjectContent) {
      throw new AppError('Content search is not enabled.', { code: 'SEARCH_UNAVAILABLE', statusCode: 501 });
    }
    const query = readRequiredString(request.query.q, 'q', 'Search query is required');
    const maxResults = typeof request.query.limit === 'string' ? Number.parseInt(request.query.limit, 10) : undefined;
    response.json(await services.searchProjectContent(readProjectId(request), {
      query,
      caseSensitive: request.query.caseSensitive === 'true',
      regex: request.query.regex === 'true',
      glob: typeof request.query.glob === 'string' ? request.query.glob : undefined,
      maxResults: Number.isFinite(maxResults) ? maxResults : undefined,
    }));
  }, logger));

  router.get('/projects/:projectId/files/binary-preview', createRouteHandler(async (request, response) => {
    if (!services.readBinaryPreview) {
      throw new AppError('Binary preview is not enabled.', { code: 'BINARY_PREVIEW_UNAVAILABLE', statusCode: 501 });
    }
    const filePath = readRequiredString(request.query.path, 'path', 'Invalid file path');
    const maxBytes = typeof request.query.maxBytes === 'string' ? Number.parseInt(request.query.maxBytes, 10) : undefined;
    response.json(await services.readBinaryPreview(readProjectId(request), filePath, Number.isFinite(maxBytes) ? maxBytes : undefined));
  }, logger));

  router.post('/projects/:projectId/files/create', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    if (!body.name || !body.type) {
      throw new AppError('Name and type are required', {
        code: 'FILE_TREE_ENTRY_FIELDS_REQUIRED',
        statusCode: 400,
      });
    }
    const name = readRequiredString(body.name, 'name');
    const type = readEntryType(body.type);
    const parentPath = readOptionalString(body.path) ?? '';
    response.json(await services.createEntry({
      projectId: readProjectId(request),
      parentPath,
      type,
      name,
    }));
  }, logger));

  router.put('/projects/:projectId/files/rename', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    if (!body.oldPath || !body.newName) {
      throw new AppError('oldPath and newName are required', {
        code: 'FILE_TREE_RENAME_FIELDS_REQUIRED',
        statusCode: 400,
      });
    }
    response.json(await services.renameEntry({
      projectId: readProjectId(request),
      oldPath: readRequiredString(body.oldPath, 'oldPath'),
      newName: readRequiredString(body.newName, 'newName'),
    }));
  }, logger));

  router.delete('/projects/:projectId/files', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    const targetPath = readRequiredString(body.path, 'path', 'Path is required');
    response.json(await services.deleteEntry({
      projectId: readProjectId(request),
      targetPath,
    }));
  }, logger));

  const uploadHandler = createRouteHandler(async (request, response) => {
    const uploadedRequest = request as UploadedRequest;
    const body = readBody(request);
    const files = normalizeUploadedFiles(uploadedRequest);
    response.json(await services.storeUploadedFiles({
      projectId: readProjectId(request),
      targetPath: readOptionalString(body.targetPath) ?? '',
      relativePaths: readRelativePaths(body.relativePaths),
      requestedFileCount: readRequestedFileCount(body.requestedFileCount, files.length),
      files,
    }));
  }, logger);

  router.post(
    '/projects/:projectId/files/upload',
    (request: Request, response: Response, next: NextFunction) => {
      uploadFilesMiddleware(request, response, (error?: unknown) => {
        if (!error) {
          void uploadHandler(request, response, next);
          return;
        }

        const errorCode = typeof error === 'object' && error !== null && 'code' in error
          ? String(error.code)
          : null;
        if (errorCode === 'LIMIT_FILE_SIZE') {
          response.status(400).json({
            error: `File too large. Maximum size is ${uploadLimits.maximumFileSizeMegabytes}MB.`,
          });
          return;
        }
        if (errorCode === 'LIMIT_FILE_COUNT') {
          response.status(400).json({
            error: `Too many files. Maximum is ${uploadLimits.maximumFileCount} files.`,
          });
          return;
        }

        const message = error instanceof Error ? error.message : String(error);
        response.status(500).json({ error: message });
      });
    },
  );

  return router;
}
