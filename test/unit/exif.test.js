'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { addStickerMetadata } = require('../../src/media/exif');
const { parseWebp } = require('../../src/media/webp');

/** Minimal extended WebP: RIFF header + VP8X chunk (512x512, animated). */
function vp8xWebp() {
    const vp8x = Buffer.alloc(18);
    vp8x.write('VP8X', 0, 'ascii');
    vp8x.writeUInt32LE(10, 4);
    vp8x[8] = 0x02;
    vp8x.writeUIntLE(511, 12, 3);
    vp8x.writeUIntLE(511, 15, 3);
    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 'ascii');
    riff.writeUInt32LE(4 + vp8x.length, 4);
    riff.write('WEBP', 8, 'ascii');
    return Buffer.concat([riff, vp8x]);
}

function metadataOf(buffer) {
    const at = buffer.lastIndexOf('EXIF');
    const size = buffer.readUInt32LE(at + 4);
    const exif = buffer.subarray(at + 8, at + 8 + size);
    return JSON.parse(exif.subarray(22).toString('utf8'));
}

test('adds pack name and author as an EXIF chunk', () => {
    const output = addStickerMetadata(vp8xWebp(), { packName: 'pack', author: 'me' });
    assert.equal(output.readUInt32LE(4) + 8, output.length);
    assert.ok(output[20] & 0x08, 'EXIF flag set in VP8X');
    const meta = metadataOf(output);
    assert.equal(meta['sticker-pack-name'], 'pack');
    assert.equal(meta['sticker-pack-publisher'], 'me');
    assert.deepEqual(parseWebp(output), { ...parseWebp(vp8xWebp()) });
});

test('replaces an existing EXIF chunk instead of adding a second one', () => {
    const once = addStickerMetadata(vp8xWebp(), { packName: 'a' });
    const twice = addStickerMetadata(once, { packName: 'b' });
    assert.equal(twice.toString('latin1').split('EXIF').length - 1, 1);
    assert.equal(metadataOf(twice)['sticker-pack-name'], 'b');
});

test('returns the input unchanged without metadata or for non-VP8X files', () => {
    const input = vp8xWebp();
    assert.equal(addStickerMetadata(input, {}), input);
    const notWebp = Buffer.from('hello world, not a webp file');
    assert.equal(addStickerMetadata(notWebp, { packName: 'x' }), notWebp);
});
