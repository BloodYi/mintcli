import JSZip from 'jszip';

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_ENTRY_COUNT = 1500;
const MAX_SETTINGS_LENGTH = 512 * 1024;

type ModelSettings = {
  Version?: unknown;
  FileReferences?: {
    Moc?: unknown;
    Textures?: unknown;
  };
};

/** Opens a local Cubism model ZIP and verifies its required model data and textures. */
export async function readModelArchive(archive: Blob) {
  if (archive.size === 0 || archive.size > MAX_ARCHIVE_BYTES) throw new Error('Invalid archive size');
  const zip = await JSZip.loadAsync(await archive.arrayBuffer());
  const entries = Object.values(zip.files).filter((entry) => !entry.dir && !entry.name.startsWith('__MACOSX/'));
  if (entries.length > MAX_ENTRY_COUNT) throw new Error('Too many archive entries');
  const models = entries.filter((entry) => entry.name.endsWith('.model3.json'));
  if (models.length !== 1) throw new Error('Expected one model3.json file');

  const entry = models[0];
  const text = await entry.async('string');
  if (text.length > MAX_SETTINGS_LENGTH) throw new Error('Model definition is too large');
  const model = JSON.parse(text) as ModelSettings | null;
  const { Moc, Textures } = model?.FileReferences ?? {};
  if (model?.Version !== 3 || typeof Moc !== 'string' || !Moc.endsWith('.moc3') ||
    !Array.isArray(Textures) || Textures.length === 0) {
    throw new Error('Invalid Cubism file references');
  }

  const directory = entry.name.slice(0, entry.name.lastIndexOf('/') + 1);
  const requiredFiles: unknown[] = [Moc, ...Textures];
  if (!requiredFiles.every((name) => (
    typeof name === 'string' &&
    !name.split('/').some((segment) => segment === '..' || segment === '') &&
    !/[:\\\x00-\x1f]/.test(name) &&
    Boolean(zip.file(directory + name))
  ))) throw new Error('Model data or textures are missing');

  return zip;
}
