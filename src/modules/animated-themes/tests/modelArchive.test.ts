import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { test } from 'vitest';

import { readModelArchive } from '@/modules/animated-themes/modelArchive';

async function makeArchive(texture: string) {
  const zip = new JSZip();
  zip.file('model/character.model3.json', JSON.stringify({
    Version: 3,
    FileReferences: { Moc: 'character.moc3', Textures: [texture] },
  }));
  zip.file('model/character.moc3', 'MOC3');
  zip.file('model/textures/00.png', 'texture fixture');
  const bytes = await zip.generateAsync({ type: 'arraybuffer' });
  // The test DOM lacks Blob.arrayBuffer, which browsers provide.
  return Object.assign(new Blob([bytes]), { arrayBuffer: async () => bytes });
}

test('accepts a nested model with its required local resources', async () => {
  const zip = await readModelArchive(await makeArchive('textures/00.png'));
  assert.ok(zip.file('model/character.model3.json'));
  assert.ok(zip.file('model/textures/00.png'));
});

test('rejects missing and external texture references', async () => {
  await assert.rejects(() => makeArchive('textures/01.png').then(readModelArchive), /missing/);
  await assert.rejects(() => makeArchive('https://example.com/texture.png').then(readModelArchive), /missing/);
});
