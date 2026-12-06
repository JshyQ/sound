'use strict';

/**
 * Link command: `!ses <YouTube/TikTok link> [start-end]`. Parses the text,
 * accepts only YouTube and TikTok hosts, and downloads the requested part of
 * the video with yt-dlp.
 *
 * Security: yt-dlp runs through `execFile` (no shell), the URL comes after
 * `--` so it can never be read as an option, and only https/http links whose
 * host is on {@link ALLOWED_HOSTS} are passed at all.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { UserError } = require('../errors');

const execFileAsync = promisify(execFile);

const ALLOWED_HOSTS = Object.freeze(new Set([
    'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be',
    'tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'
]));

const DOWNLOAD_TIMEOUT_MS = 150_000;
const MAX_FILESIZE = '200M';
const FORMAT = 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b[height<=720]/b';
/** Read on each call: `.env` may be loaded after this module. */
const ytdlpBinary = () => process.env.YTDLP_PATH || 'yt-dlp';

/**
 * Parses `12`, `1:05` or `1:02:03` into seconds.
 *
 * @param {string} text
 * @returns {number | null}
 */
function parseTime(text) {
    if (!/^\d{1,2}(:\d{1,2}){0,2}(\.\d+)?$/.test(text)) return null;
    return text.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

/**
 * @param {string | undefined} text `0:12-0:17`
 * @returns {{ start: number, end: number } | null | undefined} `undefined` when
 *   no range was given, `null` when it is malformed.
 */
function parseRange(text) {
    if (!text) return undefined;
    const parts = text.split('-');
    if (parts.length !== 2) return null;
    const start = parseTime(parts[0]);
    const end = parseTime(parts[1]);
    if (start === null || end === null || end <= start) return null;
    return { start, end };
}

/**
 * @param {string} raw
 * @returns {URL | null} The URL when it is http(s) and on an allowed host.
 */
function allowedUrl(raw) {
    let url;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return ALLOWED_HOSTS.has(url.hostname.toLowerCase()) ? url : null;
}

/**
 * Reads a link command from message text. Pure function.
 *
 * @param {string | null | undefined} text
 * @param {string} command Trigger word, lower case.
 * @returns {{ url: string, range: { start: number, end: number } | null | undefined, valid: boolean } | null}
 *   `null` when the text is not a link command at all.
 */
function parseLinkCommand(text, command) {
    const words = (text || '').trim().split(/\s+/);
    if (words[0].toLowerCase() !== command || !words[1] || !/^https?:\/\//i.test(words[1])) return null;
    const url = allowedUrl(words[1]);
    const range = parseRange(words[2]);
    return { url: url ? url.href : words[1], range, valid: Boolean(url) };
}

/** @param {number} seconds */
const formatSeconds = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/**
 * Downloads `[start, end)` of the linked video into `dir` and returns the file.
 *
 * @param {{ url: string, range: { start: number, end: number } | null | undefined }} link
 * @param {string} dir Job work directory.
 * @param {number} maxSeconds Longest clip allowed.
 * @returns {Promise<{ file: string, start: number, end: number }>}
 */
async function downloadLink(link, dir, maxSeconds) {
    const start = link.range ? link.range.start : 0;
    const end = link.range ? Math.min(link.range.end, start + maxSeconds) : maxSeconds;
    const template = path.join(dir, 'link.%(ext)s');
    const args = [
        '--no-playlist', '--no-warnings', '--quiet', '--no-progress', '--no-config',
        '-f', FORMAT, '--merge-output-format', 'mp4', '--max-filesize', MAX_FILESIZE,
        '--download-sections', `*${start}-${end}`, '--force-keyframes-at-cuts',
        '-o', template, '--', link.url
    ];
    try {
        await execFileAsync(ytdlpBinary(), args, { timeout: DOWNLOAD_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    } catch (error) {
        if (error && error.code === 'ENOENT') throw new Error('yt-dlp is not installed or not on PATH');
        const detail = String(error && (error.stderr || error.message) || '').split('\n').find((line) => line.includes('ERROR')) || '';
        throw new UserError(`Bu linkteki videoyu indiremedim.${detail ? ` (${detail.replace(/^ERROR:\s*/, '').slice(0, 150)})` : ''}`);
    }
    const file = fs.readdirSync(dir).filter((name) => name.startsWith('link.') && !name.endsWith('.part'))
        .map((name) => path.join(dir, name))[0];
    if (!file || fs.statSync(file).size === 0) {
        throw new UserError('Bu linkteki videoyu indiremedim. Link doğru mu, video herkese açık mı?');
    }
    return { file, start, end };
}

module.exports = { ALLOWED_HOSTS, parseTime, parseRange, allowedUrl, parseLinkCommand, downloadLink, formatSeconds };
