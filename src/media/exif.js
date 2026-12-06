'use strict';

/**
 * Adds WhatsApp sticker metadata (pack name, author, emojis) to a WebP file as
 * an EXIF chunk. WhatsApp shows the pack name and author when the sticker is
 * tapped and when it is saved to favourites.
 */

const crypto = require('crypto');

const VP8X_EXIF_FLAG = 0x08;
const MAX_FIELD_LENGTH = 64;

/** TIFF header with one IFD entry (tag 0x5741, type UNDEFINED) pointing at the JSON. */
function exifPayload(json) {
    const data = Buffer.from(json, 'utf8');
    const header = Buffer.from([
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    header.writeUInt32LE(data.length, 14);
    return Buffer.concat([header, data]);
}

function cleanField(value) {
    return String(value || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, MAX_FIELD_LENGTH);
}

/** Returns the buffer without any existing EXIF chunk, and the chunk list start. */
function stripExif(buffer) {
    const chunks = [];
    let position = 12;
    while (position + 8 <= buffer.length) {
        const size = buffer.readUInt32LE(position + 4);
        const end = Math.min(buffer.length, position + 8 + size + (size & 1));
        if (buffer.toString('ascii', position, position + 4) !== 'EXIF') chunks.push(buffer.subarray(position, end));
        position = end;
    }
    return chunks;
}

/**
 * @param {Buffer} webp Whole WebP file.
 * @param {{ packName?: string, author?: string, emojis?: string[] }} meta
 * @returns {Buffer} New WebP with the metadata; the input unchanged when it is
 *   not an extended (VP8X) WebP or when there is nothing to write.
 */
function addStickerMetadata(webp, { packName, author, emojis = [] } = {}) {
    const name = cleanField(packName);
    const publisher = cleanField(author);
    if (!name && !publisher) return webp;
    if (!webp || webp.length < 30 || webp.toString('ascii', 0, 4) !== 'RIFF' ||
        webp.toString('ascii', 8, 12) !== 'WEBP' || webp.toString('ascii', 12, 16) !== 'VP8X') return webp;

    const json = JSON.stringify({
        'sticker-pack-id': crypto.randomUUID(),
        'sticker-pack-name': name,
        'sticker-pack-publisher': publisher,
        emojis
    });
    const payload = exifPayload(json);
    const chunkHeader = Buffer.alloc(8);
    chunkHeader.write('EXIF', 0, 'ascii');
    chunkHeader.writeUInt32LE(payload.length, 4);
    const padding = payload.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0);

    const chunks = stripExif(webp).map((chunk) => Buffer.from(chunk));
    chunks[0][8] |= VP8X_EXIF_FLAG;
    const body = Buffer.concat([...chunks, chunkHeader, payload, padding]);

    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 'ascii');
    riff.writeUInt32LE(4 + body.length, 4);
    riff.write('WEBP', 8, 'ascii');
    return Buffer.concat([riff, body]);
}

module.exports = { addStickerMetadata };
