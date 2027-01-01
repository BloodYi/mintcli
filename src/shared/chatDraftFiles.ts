import { MAX_FILE_UPLOAD_SIZE_BYTES } from '@/shared/constants';
import type { ChatAttachment } from '@/shared/types';

// A draft keeps browser File identity across navigation, including two uploads
// with the same name. Only server descriptors survive reloading this tab.
const filesByScope = new Map<string, File[]>();
const EMPTY_FILES: File[] = [];
const listeners = new Set<() => void>();
let uploaded = new WeakMap<File, ChatAttachment>();
let storageKey = '';

function persistUploads() {
  if (!storageKey) return;
  const entries: [string, ChatAttachment[]][] = [];
  for (const [scope, files] of filesByScope) {
    const descriptors: ChatAttachment[] = [];
    for (const file of files) {
      const cached = uploaded.get(file);
      if (!cached?.path || /^(?:data|blob|https?|javascript):/i.test(cached.path)) continue;
      const { path, name, mimeType, size } = cached;
      descriptors.push({ path, name, mimeType, size });
    }
    if (descriptors.length) entries.push([scope, descriptors]);
  }
  try {
    if (entries.length) sessionStorage.setItem(storageKey, JSON.stringify(entries));
    else sessionStorage.removeItem(storageKey);
  } catch { /* Navigation still works when storage is disabled. */ }
}

function inlineImage(data: string, name: string | undefined, index: number): File | null {
  const match = /^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.exec(data);
  if (!match || data.length > Math.ceil(MAX_FILE_UPLOAD_SIZE_BYTES / 3) * 4 + match[0].length) return null;
  try {
    const bytes = atob(data.slice(match[0].length));
    if (!bytes.length || bytes.length > MAX_FILE_UPLOAD_SIZE_BYTES) return null;
    const type = match[1].toLowerCase().replace(/^jpg$/, 'jpeg');
    const buffer = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) buffer[i] = bytes.charCodeAt(i);
    return new File([buffer], name || `image-${index + 1}.${type}`, { type: `image/${type}` });
  } catch {
    return null;
  }
}

/** Rebuild a composer list from history or a queued message, without fetching arbitrary URLs. */
function fromHistory(descriptors: unknown[], originals: File[] = []): File[] {
  const available = [...originals];
  const files: File[] = [];
  for (const item of descriptors) {
    const entry = typeof item === 'string' ? { path: item } : item;
    if (!entry || typeof entry !== 'object') continue;
    const value = entry as Record<string, unknown>;
    const name = typeof value.name === 'string' ? value.name : undefined;
    const path = typeof value.path === 'string' ? value.path.trim() : '';
    if (!path || /^data:/i.test(path)) {
      const file = inlineImage(typeof value.data === 'string' ? value.data : path, name, files.length);
      if (file) files.push(file);
      continue;
    }
    if (/^(?:https?|blob|javascript):/i.test(path)) continue;
    const existing = available.findIndex((file) => uploaded.get(file)?.path === path);
    if (existing >= 0) {
      files.push(...available.splice(existing, 1));
      continue;
    }
    const filename = name || path.split(/[\\/]/).pop() || 'attachment';
    const image = /\.(png|jpe?g|gif|webp|svg|avif)$/i;
    const extension = (image.exec(path) || image.exec(filename))?.[1]?.toLowerCase();
    const mimeType = typeof value.mimeType === 'string' && value.mimeType && value.mimeType !== 'application/octet-stream'
      ? value.mimeType
      : extension ? `image/${extension.replace(/^jpg$/, 'jpeg').replace(/^svg$/, 'svg+xml')}` : '';
    // This File is an identity for a server asset. Its bytes never need to be uploaded.
    const file = new File([], filename, { type: mimeType });
    uploaded.set(file, {
      path,
      ...(name ? { name } : {}),
      ...(typeof value.mimeType === 'string' ? { mimeType: value.mimeType } : {}),
      ...(typeof value.size === 'number' && value.size >= 0 ? { size: value.size } : {}),
    });
    files.push(file);
  }
  return files;
}

/** Shared by the chat composer and account draft lifecycle so a late upload belongs only to its original draft. */
export const chatDraftFiles = {
  fromHistory,
  read(scope: string): File[] {
    return filesByScope.get(scope) ?? EMPTY_FILES;
  },
  write(scope: string, files: File[]) {
    if (files.length) filesByScope.set(scope, files);
    else filesByScope.delete(scope);
    persistUploads();
    listeners.forEach((listener) => listener());
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  uploaded(file: File) {
    return uploaded.get(file);
  },
  rememberUpload(file: File, descriptor: ChatAttachment) {
    uploaded.set(file, descriptor);
    persistUploads();
  },
  hydrate(userKey: string) {
    if (storageKey) return;
    storageKey = 'mintcli-draft-files:' + userKey;
    try {
      const entries: unknown = JSON.parse(sessionStorage.getItem(storageKey) || '[]');
      if (!Array.isArray(entries)) return;
      for (const row of entries) {
        if (!Array.isArray(row)) continue;
        const [scope, saved] = row;
        if (typeof scope !== 'string' || !Array.isArray(saved) || filesByScope.has(scope)) continue;
        const files = fromHistory(saved);
        if (files.length) filesByScope.set(scope, files);
      }
    } catch { /* Ignore incomplete mirrors. */ }
    listeners.forEach((listener) => listener());
  },
  reset() {
    filesByScope.clear();
    uploaded = new WeakMap();
    persistUploads();
    storageKey = '';
    listeners.forEach((listener) => listener());
  },
};
