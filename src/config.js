'use strict';

/**
 * Runtime configuration.
 *
 * Every setting is read from environment variables. When a `.env` file exists
 * in the working directory it is loaded first; variables already present in the
 * real environment take precedence over the file.
 */

const fs = require('node:fs');
const path = require('node:path');

/** WhatsApp's sticker *pack* and intent cap, used as the fallback budget. */
const MAX_STICKER_BYTES = 500 * 1000;
/** What the server accepts for a sent animated sticker (~1 MB). */
const DEFAULT_STICKER_KB = 1000;

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

/**
 * Loads `KEY=value` pairs from a `.env` file into `process.env` if the file exists.
 *
 * @param {string} [file] Path to the env file. Defaults to `./.env`.
 * @returns {boolean} `true` when a file was found and loaded.
 */
function loadEnvFile(file = path.join(process.cwd(), '.env')) {
    if (!fs.existsSync(file) || typeof process.loadEnvFile !== 'function') return false;
    process.loadEnvFile(file);
    return true;
}

/**
 * Parses a numeric variable.
 *
 * @param {string | undefined} raw
 * @param {number} fallback
 * @param {{ min?: number, max?: number }} [limits]
 * @returns {number}
 */
function parseNumber(raw, fallback, { min = -Infinity, max = Infinity } = {}) {
    const value = raw === undefined || String(raw).trim() === '' ? NaN : Number(raw);
    const result = Number.isFinite(value) ? value : fallback;
    return Math.min(max, Math.max(min, result));
}

/**
 * @param {string | undefined} raw
 * @param {boolean} fallback
 * @returns {boolean}
 */
function parseFlag(raw, fallback) {
    if (raw === undefined) return fallback;
    const normalized = String(raw).trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
    return fallback;
}

/**
 * @param {string | undefined} raw
 * @returns {string | null}
 */
const optional = (raw) => (raw && String(raw).trim() ? String(raw).trim() : null);

/**
 * Builds the immutable configuration object used by the whole bot.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [cwd]
 */
function loadConfig(env = process.env, cwd = process.cwd()) {
    const debug = parseFlag(env.DEBUG, false);
    const cloudName = optional(env.CLOUDINARY_CLOUD_NAME);
    const cloudKey = optional(env.CLOUDINARY_API_KEY);
    const cloudSecret = optional(env.CLOUDINARY_API_SECRET);
    const cloudPreset = optional(env.CLOUDINARY_UPLOAD_PRESET);

    return Object.freeze({
        command: (env.COMMAND || '!a').trim().toLowerCase(),
        testCommand: (env.TEST_COMMAND || '!t').trim().toLowerCase(),

        maxSeconds: parseNumber(env.MAX_SECONDS, 30, { min: 1, max: 120 }),
        maxFrames: parseNumber(env.MAX_FRAMES, 900, { min: 30, max: 3600 }),
        maxStickerBytes: Math.round(parseNumber(env.MAX_STICKER_KB, DEFAULT_STICKER_KB, { min: 100, max: 3000 }) * 1024),
        fallbackStickerBytes: Math.round(parseNumber(env.FALLBACK_STICKER_KB, 500, { min: 100, max: 3000 }) * 1024),
        /** Clips at least this long are encoded with temporal prediction first. */
        interframeMinSeconds: parseNumber(env.INTERFRAME_MIN_SECONDS, 0, { min: 0, max: 120 }),

        audioKbps: parseNumber(env.AUDIO_KBPS, 64, { min: 16, max: 128 }),
        audioApplication: (env.AUDIO_APPLICATION || 'audio').trim().toLowerCase() === 'voip' ? 'voip' : 'audio',
        audioLoudness: parseFlag(env.AUDIO_LOUDNESS, true),
        audioLeadMs: parseNumber(env.AUDIO_LEAD_MS, 100, { min: 0, max: 2000 }),

        /** Optional Cloudinary encoding. Needs a cloud name plus either a preset or key + secret. */
        cloudinary: Object.freeze({
            enabled: parseFlag(env.CLOUDINARY_ENABLED, false) && Boolean(cloudName) &&
                Boolean(cloudPreset || (cloudKey && cloudSecret)),
            cloud: cloudName,
            key: cloudKey,
            secret: cloudSecret,
            preset: cloudPreset,
            /** `fill` crops to a square, `pad` letterboxes on transparent. */
            fit: (env.CLOUDINARY_FIT || 'fill').trim().toLowerCase() === 'pad' ? 'pad' : 'fill',
            keep: parseFlag(env.CLOUDINARY_KEEP, false)
        }),

        maxParallelJobs: parseNumber(env.MAX_PARALLEL_JOBS, 2, { min: 1, max: 16 }),
        maxMessageAgeSeconds: parseNumber(env.MAX_MESSAGE_AGE_SECONDS, 600, { min: 30 }),
        catchUpOnStart: parseFlag(env.CATCH_UP_ON_START, false),
        jobTimeoutMs: parseNumber(env.JOB_TIMEOUT_SECONDS, 600, { min: 30 }) * 1000,
        ffmpegTimeoutMs: parseNumber(env.FFMPEG_TIMEOUT_SECONDS, 300, { min: 10 }) * 1000,
        replyToMessage: parseFlag(env.REPLY_TO_MESSAGE, true),
        notifyErrors: parseFlag(env.NOTIFY_ERRORS, true),

        sessionDir: path.resolve(cwd, env.SESSION_DIR || 'whatsapp_session'),
        sessionLock: parseFlag(env.SESSION_LOCK, true),
        healthFile: env.HEALTH_FILE ? path.resolve(cwd, env.HEALTH_FILE) : null,
        pairingNumber: (env.PAIRING_NUMBER || '').replace(/\D/g, ''),

        saveOutputs: parseFlag(env.SAVE_OUTPUTS, false),
        outputsDir: path.resolve(cwd, env.OUTPUTS_DIR || 'outputs'),
        keepOutputs: parseNumber(env.KEEP_OUTPUTS, 15, { min: 1 }),

        debug,
        verifyUpload: parseFlag(env.VERIFY_UPLOAD, debug)
    });
}

module.exports = { MAX_STICKER_BYTES, DEFAULT_STICKER_KB, loadEnvFile, loadConfig, parseNumber, parseFlag };
