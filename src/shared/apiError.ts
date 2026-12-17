export type ApiErrorPayload = {
  error?: string | { code?: string; message?: string };
  message?: string;
  detail?: string;
};

/**
 * Extracts a human-readable message from both legacy `{ error: string }` and
 * structured AppError `{ success: false, error: { code, message } }` payloads.
 */
export function extractApiErrorMessage(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== 'object') {
    return fallback;
  }
  const obj = payload as ApiErrorPayload;
  if (typeof obj.detail === 'string' && obj.detail.trim()) {
    return obj.detail.trim();
  }
  if (typeof obj.error === 'string' && obj.error.trim()) {
    return obj.error.trim();
  }
  if (obj.error && typeof obj.error === 'object' && typeof obj.error.message === 'string' && obj.error.message.trim()) {
    return obj.error.message.trim();
  }
  if (typeof obj.message === 'string' && obj.message.trim()) {
    return obj.message.trim();
  }
  return fallback;
}
