export { appendFilesInputTag, buildCodexInputItems, normalizeImageDescriptors } from './image-attachments.js';
export { createCompleteMessage, createNormalizedMessage, generateMessageId } from './utils.js';
export type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from './types.js';
// Used by the connections module for validated application errors and thin routes.
export { AppError, asyncHandler } from './utils.js';

// Used by Token Monitor to resolve packaged parser assets.
export { findApplicationRoot, getAppDataDir, getModuleDirectory } from './utils.js';

// Used by Token Monitor to read and normalize titles from indexed Codex homes.
export { buildLookupMap, normalizeSessionName } from './utils.js';

// Used by provider and account modules to share the isolated CLI selection.
export { resolveManagedCli, resolveCodexLauncher, readCodexVersion } from './utils.js';

// Used by Token Monitor and Cursor providers to validate session folder segments on disk.
export { sanitizeLeafDirectoryName } from './utils.js';

// Used by operations monitoring and host snapshots to mask common secrets in diagnostic text.
export { redactSecrets } from './utils.js';

// Used by account authorization services to parse safe fields from native CLI output.
export { stripAnsiSequences } from './utils.js';

// Used by file-tree and assets routes for RFC 5987 downloads, Range abort handling, and cached WebP previews.
export {
  buildAttachmentDisposition,
  getImagePreviewEtag,
  isClientAbortError,
  matchesIfNoneMatch,
  normalizePreviewWidth,
  tryBuildImagePreview,
} from './media-preview.js';

export type {
  MonitorGlobalModelUsage,
  MonitorGlobalSummary,
  MonitorModelAttributionSource,
  MonitorModelPrice,
  MonitorPricing,
  MonitorSupplementRow,
  MonitorTierPrice,
  MonitorUsageLedger,
  MonitorSessionModelUsage,
  MonitorThinkTranslateCooldown,
  MonitorThinkTranslateEvent,
  MonitorThinkTranslateModelRow,
  MonitorThinkTranslateSummary,
  MonitorTimedUsageEvent,
  MonitorTokens,
  ReplyModelEvidence,
} from './types.js';
