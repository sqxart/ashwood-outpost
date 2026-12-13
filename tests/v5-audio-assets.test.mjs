import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readSync, openSync, closeSync, statSync } from 'node:fs';
import test from 'node:test';

const preservedBaseline = new Map([
  ['public/assets/audio/bgm-hub.ogg', '5eaf49e2be8f4cdae45e81b9588c77fe805537a96a69d9e512983505f6b3e186'],
  ['public/assets/audio/bgm-hub.webm', 'a71267fe6cc5e9b0c67d049312ec3b198825b9bac7dec20e5bb4c3fb35345d83'],
  ['public/assets/audio/bgm-explore.ogg', '8639d73909cd3a99e4ea21b34339fba1a2aab9e06960771232200a61bb470226'],
  ['public/assets/audio/bgm-explore.webm', '71daa9297333abd709b38cde5401ad5c6b820898bf52751a17da239d950048c5'],
  ['public/assets/audio/bgm-combat.ogg', 'ecdf3afff218035e7dcd6c9d74d284b5733cbb7af1f51a00d8bf08c75ab62167'],
  ['public/assets/audio/bgm-combat.webm', 'dd8dae56aafcdc2e02731479adc6e484c43767579fee794afa6d728ad0184cd6'],
  ['public/assets/audio/bgm-boss.ogg', '879b29346de1a1cdcc3f5d91fd10fba3c66c6832aea3a4ec52fbbec6d6e03f2f'],
  ['public/assets/audio/bgm-boss.webm', 'b707dc50a2188619cc6bb39e6dce35cbed64b925b78eb512a733f680329130ab'],
  ['public/assets/audio/amb-ashwood.ogg', 'c785e3159adf5e92593778a91ba799944371b619e57dd8906104e4af4dbe30c1'],
  ['public/assets/audio/amb-ashwood.webm', '4918a2d232532e816a1476f9fd21f5b2edb8e6b258759fb9743909f444222f79'],
  ['public/assets/audio/sfx/sfx-bridge-gate.ogg', '00d16b50151f1f22b4189afb47c691e5f40765b93162b25814560c9d85e318fe'],
  ['public/assets/audio/sfx/sfx-bridge-gate.webm', 'adad433a8aa154ff26248216d355839426ef069d39897444b040a3da50d1f649'],
  ['public/assets/audio/sfx/sfx-parry.ogg', '81676cf5c886cec89a8e41a9cea486fe8601eef0b52db6a862c6e3637b650cae'],
  ['public/assets/audio/sfx/sfx-parry.webm', 'bd3d18562b2fc2e4d42d127cefc46ad4147c3c6f7388cead8a237c3f3c3d475d'],
  ['public/assets/audio/sfx/sfx-spell-shadow.ogg', '83c79d238e7058d1f95308d120606765e203ef4055aa286044a2982149c3a284'],
  ['public/assets/audio/sfx/sfx-spell-shadow.webm', 'a5730f76e9766033c955ca8955c7489fbb769d4658ea0334b79073168aca24c9'],
  ['public/assets/audio/sfx/sfx-sword-1.ogg', '7976d72a21550b9530210f7bd77ca33a4cc4379a6189de27a840eb69fc38e40a'],
  ['public/assets/audio/sfx/sfx-sword-1.webm', 'eddbb656544cc2269ae0bd2b571afd30667ab89224a24e9fda6dfcf5e7958bce'],
  ['public/assets/audio/sfx/sfx-sword-2.ogg', '4da8dbc251a9c277bb9dad922c54e1063b222351d58871e7b70fbd14cefe6a04'],
  ['public/assets/audio/sfx/sfx-sword-2.webm', '7cdf9ce2cdf5d5b5376e885041508f53ca88a75b5fb3d2d76960e59963797282'],
  ['public/assets/audio/sfx/sfx-sword-3.ogg', '14e8b23d813e280049112ecd8d7cb09151df0787cb505ca138f37608b3871632'],
  ['public/assets/audio/sfx/sfx-sword-3.webm', 'da446a9433fa639cfa387fbec734907fe96887911283e78d2e5cdf4eeea128e6'],
]);

const readJson = relative => JSON.parse(readFileSync(new URL('../' + relative, import.meta.url), 'utf8'));
const sha256 = relative => createHash('sha256').update(readFileSync(new URL('../' + relative, import.meta.url))).digest('hex');
const manifest = readJson('public/assets/audio/audio-manifest.json');
const trackIds = [
  ...manifest.bgm.map(file => file.replace(/\.ogg$/, '')),
  ...manifest.ambience.map(file => file.replace(/\.ogg$/, '')),
  ...Object.values(manifest.sfxGroups).flat(),
];
const trackBase = id => (id.startsWith('sfx-') ? `public/assets/audio/sfx/${id}` : `public/assets/audio/${id}`);
const formats = ['ogg', 'webm', 'm4a'];
const audioFiles = trackIds.flatMap(id => formats.map(format => `${trackBase(id)}.${format}`));

function header(relative, length = 12) {
  const buffer = Buffer.alloc(length);
  const path = new URL('../' + relative, import.meta.url);
  const descriptor = openSync(path, 'r');
  try {
    readSync(descriptor, buffer, 0, length, 0);
  } finally {
    closeSync(descriptor);
  }
  return buffer;
}

test('V5 audio: 35 tracks expose complete three-format containers', () => {
  assert.equal(manifest.bgm.length, 4);
  assert.equal(manifest.ambience.length, 5);
  assert.equal(Object.values(manifest.sfxGroups).flat().length, 26);
  assert.equal(trackIds.length, 35);
  assert.equal(new Set(trackIds).size, 35);
  assert.equal(audioFiles.length, 105);
  for (const relative of audioFiles) {
    const path = new URL('../' + relative, import.meta.url);
    assert.ok(existsSync(path), `${relative} exists`);
    assert.ok(statSync(path).size > 500, `${relative} is a non-trivial asset`);
  }
  for (const id of trackIds) {
    const base = trackBase(id);
    assert.deepEqual(header(`${base}.ogg`, 4), Buffer.from('OggS'));
    assert.deepEqual(header(`${base}.webm`, 4), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    assert.equal(header(`${base}.m4a`).subarray(4, 8).toString('ascii'), 'ftyp');
  }
});

test('V5 provenance: exact track inventory and traceable source metadata', () => {
  const provenance = readJson('docs/AUDIO-PROVENANCE.json');
  assert.equal(provenance.version, 1);
  assert.equal(provenance.trackCount, 35);
  assert.deepEqual(provenance.formats, formats);
  assert.equal(provenance.tracks.length, 35);
  assert.deepEqual(
    new Set(provenance.tracks.map(track => track.id)),
    new Set(trackIds),
  );
  assert.deepEqual(
    Object.keys(provenance.kenneyPacks).sort(),
    ['impact-sounds', 'interface-sounds', 'rpg-audio', 'sci-fi-sounds'],
  );

  const serialized = JSON.stringify(provenance);
  assert.doesNotMatch(serialized, /unknown/i);
  assert.doesNotMatch(serialized, /[A-Za-z]:\\|\/Users\/|\/home\//);
  const allowedSources = new Set([
    'original-ai-pipeline',
    'opengameart-cc0',
    'kenney-cc0',
    'kenney-cc0+procedural-dsp',
    'procedural-dsp',
  ]);
  let preserved = 0;
  for (const track of provenance.tracks) {
    assert.ok(allowedSources.has(track.sourceType), `${track.id} sourceType`);
    assert.ok(track.license.trim().length > 0, `${track.id} license`);
    assert.ok(track.sourceUrl.trim().length > 0, `${track.id} sourceUrl`);
    assert.equal(typeof track.preservedOriginalOggWebm, 'boolean');
    if (track.preservedOriginalOggWebm) preserved++;
    if (track.sourceType.startsWith('kenney-')) {
      assert.match(track.sourceUrl, /^https:\/\/kenney\.nl\/assets\//);
      assert.match(track.packSha256, /^[a-f0-9]{64}$/);
      assert.ok(Array.isArray(track.sourceFiles) && track.sourceFiles.length > 0);
    }
    if (track.sourceType.includes('procedural-dsp')) {
      assert.ok(track.dspRecipe.trim().length > 0, `${track.id} dspRecipe`);
      assert.ok(Number.isInteger(track.seed), `${track.id} seed`);
    }
  }
  assert.equal(preserved, 11);
});

test('V5 provenance: disk hashes, byte counts and 105 file paths match', () => {
  const provenance = readJson('docs/AUDIO-PROVENANCE.json');
  const expectedPaths = new Set(audioFiles);
  const recordedPaths = new Set();
  for (const track of provenance.tracks) {
    assert.deepEqual(Object.keys(track.files), formats);
    for (const format of formats) {
      const record = track.files[format];
      const expectedPath = `${trackBase(track.id)}.${format}`;
      assert.equal(record.path, expectedPath);
      recordedPaths.add(record.path);
      assert.equal(record.bytes, statSync(new URL('../' + record.path, import.meta.url)).size);
      assert.equal(record.sha256, sha256(record.path));
      assert.ok(Number.isFinite(record.durationSec) && record.durationSec > 0);
    }
  }
  assert.equal(recordedPaths.size, 105);
  assert.deepEqual(recordedPaths, expectedPaths);
});

test('V5 preserved audio: original Ogg and WebM bytes remain at the frozen baseline', () => {
  for (const [relative, expected] of preservedBaseline) {
    assert.equal(sha256(relative), expected, relative);
  }
});

test('V5 server: m4a uses the audio/mp4 MIME type', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /['"]\.m4a['"]\s*:\s*['"]audio\/mp4['"]/);
});
