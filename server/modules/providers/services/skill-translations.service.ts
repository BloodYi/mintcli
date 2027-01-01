import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { thinkTranslateService } from '@/modules/antigravity/index.js';

export type SkillTranslationInput = {
  key: string;
  name: string;
  description: string;
};

export type SkillTranslationRecord = {
  titleZh?: string;
  descriptionZh: string;
  updatedAt?: string;
};

type TranslationCacheFile = {
  version: number;
  entries: Record<string, SkillTranslationRecord>;
};

const CACHE_VERSION = 1;
const BATCH_SIZE = 10;

const getCacheFilePath = (): string =>
  path.join(os.homedir(), '.mintcli', 'skill-translations-zh.json');

let memoryCache: Record<string, SkillTranslationRecord> | null = null;
let loadPromise: Promise<Record<string, SkillTranslationRecord>> | null = null;
const inFlightByHash = new Map<string, Promise<SkillTranslationRecord | null>>();

export function computeSkillTranslationHash(name: string, description: string): string {
  return createHash('sha256')
    .update(`${name.trim()}\n${description.trim()}`)
    .digest('hex')
    .slice(0, 24);
}

export function needsChineseTranslation(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  const latinMatches = cleaned.match(/[A-Za-z]/g) ?? [];
  if (latinMatches.length < 4) return false;
  const cjkMatches = cleaned.match(/[\u4E00-\u9FFF]/g) ?? [];
  const totalLetters = latinMatches.length + cjkMatches.length;
  if (totalLetters === 0) return false;
  return cjkMatches.length / totalLetters < 0.25;
}

async function ensureCacheLoaded(): Promise<Record<string, SkillTranslationRecord>> {
  if (memoryCache) return memoryCache;
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        const raw = await fs.readFile(getCacheFilePath(), 'utf8');
        const parsed = JSON.parse(raw) as Partial<TranslationCacheFile>;
        if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
          memoryCache = { ...parsed.entries };
          return memoryCache;
        }
      } catch {
        // Cache file does not exist yet or is malformed; start empty.
      }
      memoryCache = {};
      return memoryCache;
    })();
  }
  return loadPromise;
}

async function persistCache(entries: Record<string, SkillTranslationRecord>): Promise<void> {
  const filePath = getCacheFilePath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const payload: TranslationCacheFile = {
    version: CACHE_VERSION,
    entries,
  };
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await fs.rename(tempPath, filePath);
}

function parseBatchTranslationOutput(
  translatedText: string,
  expectedCount: number,
): Array<{ descriptionZh: string } | null> {
  const results: Array<{ descriptionZh: string } | null> = Array.from(
    { length: expectedCount },
    () => null,
  );
  const lines = translatedText.replace(/\r\n/g, '\n').split('\n');
  let activeIndex = -1;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^\[(\d+)\]\s*(.+)$/.exec(line);
    if (match) {
      const idx = Number.parseInt(match[1], 10) - 1;
      if (idx >= 0 && idx < expectedCount) {
        activeIndex = idx;
        results[idx] = { descriptionZh: match[2].trim() };
      }
    } else if (activeIndex >= 0 && results[activeIndex]) {
      results[activeIndex] = {
        descriptionZh: `${results[activeIndex]!.descriptionZh} ${line}`.trim(),
      };
    }
  }

  return results;
}

async function translateSingleItem(
  item: { name: string; description: string },
): Promise<SkillTranslationRecord | null> {
  const source = item.description.replace(/\s+/g, ' ').trim();
  if (!source) return null;

  try {
    const res = await thinkTranslateService.translate({
      text: source,
      target_lang: 'zh-CN',
    });
    const out = typeof res?.translated === 'string' ? res.translated.trim() : '';
    if (!out) return null;
    const cleaned = out.replace(/^```[\w-]*\n?/, '').replace(/\n?```$/, '').trim();
    if (!cleaned) return null;
    return {
      descriptionZh: cleaned,
      updatedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

async function translateBatch(
  batch: Array<{ hash: string; name: string; description: string }>,
): Promise<Map<string, SkillTranslationRecord>> {
  const out = new Map<string, SkillTranslationRecord>();
  if (batch.length === 0) return out;

  if (batch.length === 1) {
    const single = await translateSingleItem(batch[0]);
    if (single) out.set(batch[0].hash, single);
    return out;
  }

  // thinkTranslateService already applies its own translation system prompt,
  // so pass only pure numbered source lines without meta-instructions.
  const payloadText = batch
    .map((item, idx) => `[${idx + 1}] ${item.description.replace(/\s+/g, ' ').trim()}`)
    .join('\n');

  try {
    const res = await thinkTranslateService.translate({
      text: payloadText,
      target_lang: 'zh-CN',
    });
    const raw = typeof res?.translated === 'string' ? res.translated.trim() : '';
    const cleaned = raw.replace(/^```[\w-]*\n?/, '').replace(/\n?```$/, '').trim();
    const parsed = parseBatchTranslationOutput(cleaned, batch.length);
    const now = new Date().toISOString();

    for (let i = 0; i < batch.length; i += 1) {
      const entry = parsed[i];
      if (entry && entry.descriptionZh) {
        out.set(batch[i].hash, {
          descriptionZh: entry.descriptionZh,
          updatedAt: now,
        });
      }
    }
  } catch {
    // Fall through to per-item fallback for anything missing below.
  }

  for (const item of batch) {
    if (!out.has(item.hash)) {
      const single = await translateSingleItem(item);
      if (single) out.set(item.hash, single);
    }
  }

  return out;
}

export const skillTranslationsService = {
  async translateSkills(
    items: SkillTranslationInput[],
    options: { cacheOnly?: boolean } = {},
  ): Promise<{
    translations: Record<string, { titleZh?: string; descriptionZh: string }>;
    pendingKeys: string[];
  }> {
    const cache = await ensureCacheLoaded();
    const translations: Record<string, { titleZh?: string; descriptionZh: string }> = {};
    const pendingByHash = new Map<string, { hash: string; name: string; description: string; keys: string[] }>();

    for (const item of items) {
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      const description = typeof item.description === 'string' ? item.description.trim() : '';
      const key = typeof item.key === 'string' ? item.key : '';
      if (!key || !description || !needsChineseTranslation(description)) {
        continue;
      }

      const hash = computeSkillTranslationHash(name, description);
      const cached = cache[hash];
      if (cached && cached.descriptionZh) {
        translations[key] = {
          titleZh: cached.titleZh,
          descriptionZh: cached.descriptionZh,
        };
        continue;
      }

      const existingPending = pendingByHash.get(hash);
      if (existingPending) {
        existingPending.keys.push(key);
      } else {
        pendingByHash.set(hash, { hash, name, description, keys: [key] });
      }
    }

    if (options.cacheOnly || pendingByHash.size === 0) {
      const pendingKeys: string[] = [];
      for (const entry of pendingByHash.values()) {
        pendingKeys.push(...entry.keys);
      }
      return { translations, pendingKeys };
    }

    const toFetch: Array<{ hash: string; name: string; description: string; keys: string[] }> = [];
    const waitList: Array<{ hash: string; keys: string[]; promise: Promise<SkillTranslationRecord | null> }> = [];

    for (const pending of pendingByHash.values()) {
      const inflight = inFlightByHash.get(pending.hash);
      if (inflight) {
        waitList.push({ hash: pending.hash, keys: pending.keys, promise: inflight });
      } else {
        toFetch.push(pending);
      }
    }

    let cacheDirty = false;
    for (let offset = 0; offset < toFetch.length; offset += BATCH_SIZE) {
      const chunk = toFetch.slice(offset, offset + BATCH_SIZE);
      const resolvers = new Map<string, (value: SkillTranslationRecord | null) => void>();
      for (const entry of chunk) {
        const promise = new Promise<SkillTranslationRecord | null>((resolve) => {
          resolvers.set(entry.hash, resolve);
        });
        inFlightByHash.set(entry.hash, promise);
      }

      try {
        const translatedMap = await translateBatch(chunk);
        for (const entry of chunk) {
          const record = translatedMap.get(entry.hash) ?? null;
          if (record) {
            cache[entry.hash] = record;
            cacheDirty = true;
            for (const key of entry.keys) {
              translations[key] = {
                titleZh: record.titleZh,
                descriptionZh: record.descriptionZh,
              };
            }
          }
          resolvers.get(entry.hash)?.(record);
          inFlightByHash.delete(entry.hash);
        }
      } catch {
        for (const entry of chunk) {
          resolvers.get(entry.hash)?.(null);
          inFlightByHash.delete(entry.hash);
        }
      }
    }

    for (const waited of waitList) {
      const record = await waited.promise;
      if (record) {
        for (const key of waited.keys) {
          translations[key] = {
            titleZh: record.titleZh,
            descriptionZh: record.descriptionZh,
          };
        }
      }
    }

    if (cacheDirty) {
      try {
        await persistCache(cache);
      } catch {
        // Non-fatal: keep in-memory cache even if disk write fails.
      }
    }

    const remainingPending: string[] = [];
    for (const pending of pendingByHash.values()) {
      if (!cache[pending.hash]) {
        remainingPending.push(...pending.keys);
      }
    }

    return { translations, pendingKeys: remainingPending };
  },
};
