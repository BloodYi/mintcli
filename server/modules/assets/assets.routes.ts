import express from 'express';
import multer from 'multer';

import {
  buildStoredAttachmentRecords,
  buildStoredImageRecords,
  ensureImageAssetsDir,
  isAllowedImageMimeType,
  openStoredAttachmentAsset,
} from '@/modules/assets/services/image-assets.service.js';
import {
  buildAttachmentDisposition,
  getImagePreviewEtag,
  isClientAbortError,
  matchesIfNoneMatch,
  normalizePreviewWidth,
  tryBuildImagePreview,
} from '@/shared/index.js';

const router = express.Router();

// Multer writes uploads straight into the global assets folder; the service
// owns the folder location and the response record shape.
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    ensureImageAssetsDir()
      .then((assetsDir) => cb(null, assetsDir))
      .catch((error) => cb(error as Error, ''));
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const sanitizedName = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    cb(null, `${uniqueSuffix}-${sanitizedName}`);
  },
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    if (isAllowedImageMimeType(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only JPEG, PNG, GIF, WebP, and SVG are allowed.'));
    }
  },
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB
    files: 5,
  },
});

const attachmentUpload = multer({
  storage,
  limits: {
    fileSize: 200 * 1024 * 1024,
    files: 10,
  },
});

/**
 * Stores chat image attachments in the global `~/.mintcli/assets` folder and
 * returns their absolute paths for use in provider prompts and chat history.
 */
router.post('/images', (req, res) => {
  upload.array('images', 5)(req, res, (err: unknown) => {
    if (err) {
      const message = err instanceof Error ? err.message : 'Upload failed';
      return res.status(400).json({ error: message });
    }

    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      return res.status(400).json({ error: 'No image files provided' });
    }

    res.json({ images: buildStoredImageRecords(files) });
  });
});

/**
 * Stores provider-neutral chat attachments. Files of any MIME type are
 * accepted because providers inspect them as data through their file-reading
 * tools; uploads, including videos, are capped at 10 files and 200MB per file.
 */
router.post('/files', (req, res) => {
  attachmentUpload.array('files', 10)(req, res, (err: unknown) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'File too large (max 200MB per file)' });
      }
      const message = err instanceof Error ? err.message : 'Upload failed';
      return res.status(400).json({ error: message });
    }

    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      return res.status(400).json({ error: 'No files provided' });
    }

    res.json({ attachments: buildStoredAttachmentRecords(files) });
  });
});

/**
 * Serves one stored image asset by filename. Only files directly inside the
 * global assets folder are reachable; traversal attempts resolve to null.
 */
const handleServeImageAsset: express.RequestHandler = async (req, res) => {
  const filename = String(req.params.filename || '');
  const asset = await openStoredAttachmentAsset(filename);
  if (asset.status === 'invalid') {
    return res.status(400).json({ error: 'Invalid asset filename' });
  }
  if (asset.status === 'missing') {
    return res.status(404).json({ error: 'Asset not found' });
  }

  // Stored-XSS hardening: never let the browser sniff a different type, and
  // force SVGs (which can carry scripts when rendered as a document) to
  // download instead of rendering inline.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
  if (asset.contentType === 'image/svg+xml') {
    res.setHeader('Content-Disposition', buildAttachmentDisposition(filename));
  }

  const wantPreview = req.query.preview === '1' || req.query.preview === 'true';
  if (wantPreview) {
    const previewWidth = normalizePreviewWidth(req.query.w);
    const previewEtag = getImagePreviewEtag({
      contentType: asset.contentType,
      size: asset.size,
      mtimeMs: asset.mtimeMs,
      maxWidth: previewWidth,
    });
    if (previewEtag) {
      res.setHeader('ETag', previewEtag);
      res.setHeader('Last-Modified', new Date(asset.mtimeMs).toUTCString());
      if (matchesIfNoneMatch(req.headers['if-none-match'], previewEtag)) {
        return res.status(304).end();
      }
      const preview = await tryBuildImagePreview({
        filePath: asset.filePath,
        contentType: asset.contentType,
        size: asset.size,
        mtimeMs: asset.mtimeMs,
        maxWidth: previewWidth,
      });
      if (preview) {
        if (res.destroyed) return;
        res.setHeader('Content-Type', preview.contentType);
        res.setHeader('Content-Length', String(preview.buffer.length));
        if (req.method === 'HEAD') {
          return res.status(200).end();
        }
        return res.status(200).end(preview.buffer);
      }
    }
  }

  res.setHeader('Content-Type', asset.contentType);
  res.sendFile(
    asset.filePath,
    { dotfiles: 'allow', acceptRanges: true, cacheControl: false, etag: true, lastModified: true },
    (error) => {
      if (error && !res.headersSent && !isClientAbortError(error, req, res)) {
        console.error('Error sending image asset:', error);
        res.status(500).json({ error: 'Error reading asset' });
      }
    },
  );
};

router.get('/images/:filename', handleServeImageAsset);
router.head('/images/:filename', handleServeImageAsset);

/**
 * Downloads one stored non-image attachment. Content-Disposition prevents
 * uploaded HTML or other active formats from rendering in the application.
 * Uses sendFile so large video attachments support HTTP Range seeking and
 * aborted downloads automatically release file descriptors.
 */
const handleServeFileAsset: express.RequestHandler = async (req, res) => {
  const filename = String(req.params.filename || '');
  const asset = await openStoredAttachmentAsset(filename);
  if (asset.status === 'invalid') {
    return res.status(400).json({ error: 'Invalid asset filename' });
  }
  if (asset.status === 'missing') {
    return res.status(404).json({ error: 'Asset not found' });
  }

  res.setHeader('Content-Type', asset.contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
  res.setHeader('Content-Disposition', buildAttachmentDisposition(filename));
  res.sendFile(
    asset.filePath,
    { dotfiles: 'allow', acceptRanges: true, cacheControl: false, etag: true, lastModified: true },
    (error) => {
      if (error && !res.headersSent && !isClientAbortError(error, req, res)) {
        console.error('Error sending attachment asset:', error);
        res.status(500).json({ error: 'Error reading asset' });
      }
    },
  );
};

router.get('/files/:filename', handleServeFileAsset);
router.head('/files/:filename', handleServeFileAsset);

export default router;
