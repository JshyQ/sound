'use strict';

/**
 * Optional Cloudinary encoder.
 *
 * The video is uploaded as a video asset and fetched back as an animated WebP
 * (`f_webp` + `fl_animated`, trimmed with `du_`, scaled to 512x512). Quality is
 * stepped down until the file fits the budget, so the bytes are spent by
 * Cloudinary's encoder instead of the local one.
 *
 * Every call is best effort: any failure returns `null` and the caller falls back
 * to the local encoder, so a broken key or an outage never costs a sticker.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const config = require('../config');
const { log } = require('../logger');
const { parseWebp } = require('./webp');

/** Qualities tried, best first. */
const QUALITY_LADDER = Object.freeze([85, 72, 60, 48, 36]);
/** How long to wait for an on-demand derivative to become available. */
const READY_TIMEOUT_MS = 180_000;
const POLL_MS = 2_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {Record<string, string | number>} params
 * @returns {string} Signature for the signed upload/destroy calls.
 */
function sign(params) {
    const payload = Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join('&');
    return crypto.createHash('sha1').update(payload + config.cloudinary.secret).digest('hex');
}

/** @param {string} path */
const assetPath = (path) => path.split('/').map(encodeURIComponent).join('/');

/**
 * @param {string} publicId
 * @param {string} transform
 * @returns {Promise<Buffer>} The derivative bytes.
 */
async function fetchDerivative(publicId, transform) {
    const url = `https://res.cloudinary.com/${config.cloudinary.cloud}/video/upload/${transform}/${assetPath(publicId)}.webp`;
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const response = await fetch(url);
        if (response.ok) return Buffer.from(await response.arrayBuffer());
        if ([404, 420, 423, 425, 503].includes(response.status)) {
            await sleep(POLL_MS);
            continue;
        }
        throw new Error(`Cloudinary derivative HTTP ${response.status}`);
    }
    throw new Error('timed out waiting for Cloudinary to render the sticker');
}

/**
 * @param {string} file Video to upload.
 * @returns {Promise<string>} Public id of the uploaded asset.
 */
async function upload(file) {
    const form = new FormData();
    form.append('file', new Blob([await fs.promises.readFile(file)]), 'input.mp4');
    if (config.cloudinary.preset) {
        form.append('upload_preset', config.cloudinary.preset);
    } else {
        const params = { timestamp: Math.floor(Date.now() / 1000), folder: 'sticker-bot' };
        form.append('api_key', config.cloudinary.key);
        for (const [key, value] of Object.entries(params)) form.append(key, String(value));
        form.append('signature', sign(params));
    }

    const response = await fetch(`https://api.cloudinary.com/v1_1/${config.cloudinary.cloud}/video/upload`,
        { method: 'POST', body: form });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error && body.error.message ? body.error.message : `upload HTTP ${response.status}`);
    if (!body.public_id) throw new Error('Cloudinary returned no public id');
    return body.public_id;
}

/**
 * @param {string} publicId
 */
async function destroy(publicId) {
    if (config.cloudinary.keep || !config.cloudinary.secret) return;
    try {
        const params = { public_id: publicId, timestamp: Math.floor(Date.now() / 1000) };
        const body = new URLSearchParams();
        for (const [key, value] of Object.entries(params)) body.append(key, String(value));
        body.append('api_key', config.cloudinary.key);
        body.append('signature', sign(params));
        await fetch(`https://api.cloudinary.com/v1_1/${config.cloudinary.cloud}/video/destroy`, { method: 'POST', body });
    } catch (error) {
        log('WARN', `could not delete the Cloudinary asset: ${error.message}`);
    }
}

/**
 * @param {number} fps
 * @param {number} quality
 * @param {number} duration
 * @returns {string} Transformation component of the delivery URL.
 */
function transform(fps, quality, duration) {
    const framing = config.cloudinary.fit === 'pad'
        ? ['w_512', 'h_512', 'c_pad', 'b_transparent']
        : ['w_512', 'h_512', 'c_fill', 'g_center'];
    return [...framing, `du_${Math.max(1, duration).toFixed(2)}`, `fps_${fps}`, `q_${quality}`, 'f_webp', 'fl_animated'].join(',');
}

/**
 * Encodes `input` through Cloudinary.
 *
 * @param {string} input
 * @param {string} output
 * @param {{ duration: number, fps: number, maxBytes: number }} params
 * @returns {Promise<object | null>} Sticker result, or `null` when the provider is off.
 */
async function encode(input, output, { duration, fps, maxBytes }) {
    if (!config.cloudinary.enabled) return null;

    const publicId = await upload(input);
    let smallest = Infinity;
    try {
        for (const [index, quality] of QUALITY_LADDER.entries()) {
            const buffer = await fetchDerivative(publicId, transform(fps, quality, duration));
            const info = parseWebp(buffer);
            if (!info || !info.animated || info.width !== 512 || info.height !== 512 || info.frames < 2) {
                throw new Error('Cloudinary returned a malformed sticker');
            }
            await fs.promises.writeFile(output, buffer);
            smallest = buffer.length;
            if (buffer.length <= maxBytes) {
                return { fps, quality, mode: 'inter', bytes: buffer.length, encodes: index + 1, strategy: 'cloudinary', oversized: false };
            }
        }
        return { fps, quality: QUALITY_LADDER[QUALITY_LADDER.length - 1], mode: 'inter', bytes: smallest, encodes: QUALITY_LADDER.length, strategy: 'cloudinary', oversized: true };
    } finally {
        await destroy(publicId);
    }
}

module.exports = { encode, QUALITY_LADDER };
