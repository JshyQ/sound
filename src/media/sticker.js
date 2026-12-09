'use strict';

/**
 * Video -> animated WebP sticker (512x512, under a byte budget).
 *
 * Two providers, in order:
 *
 *   1. Cloudinary, when configured (`src/media/cloudinary.js`): the clip is
 *      rendered server side, which spends the byte budget with a dedicated
 *      encoder and keeps the CPU free. Any failure falls through to the local one.
 *   2. The local encoder, in two modes: `intra` (complete picture per frame) and
 *      `inter` (temporal prediction via `libwebp_anim`, or `libwebp` on FFmpeg >= 7).
 *      `inter` is several times smaller on real footage and is preferred whenever
 *      it is available; its block-reuse tolerance is pinned low so it does not smear.
 *
 * The local path predicts its result from a short lossless sample (three
 * 1-second windows), picks the highest frame rate that keeps an acceptable
 * quality inside the budget, encodes, then steps down or upgrades by one step.
 * Encoder options are read from FFmpeg before use, and an encode that fails with
 * the tuned options is retried with the bare minimum. The function only returns
 * once a sticker file exists.
 */

const fs = require('node:fs');
const os = require('node:os');
const { log, firstLine } = require('../logger');
const { runFfmpeg, supportsEncoder, supportsAnimatedWebp, encoderOptions } = require('./ffmpeg');
const { parseWebp } = require('./webp');
const cloudinary = require('./cloudinary');

const STICKER_SIZE = 512;
const SHORT_CLIP_SECONDS = 4;
const DIRECT_ENCODE = Object.freeze({ fps: 30, quality: 80, mode: 'intra' });

/** Frame rates considered, best first. */
const FPS_LADDER = Object.freeze([30, 24, 20]);
/** libwebp quality levels (0-100), best first. */
const QUALITY_LADDER = Object.freeze([90, 80, 70, 60, 50, 42, 35, 28, 22]);
/** Minimum quality worth trading frames for, relaxed in order. */
const QUALITY_FLOORS = Object.freeze([45, 25]);

/** libwebp effort (0-6). */
const COMPRESSION_LEVEL = 5;
/** Entropy-analysis passes; more is slower and slightly smaller. */
const ANALYSIS_PASSES = 3;

/** Block-reuse tolerance of the temporal encoder by quality, best first. */
const CR_THRESHOLD_STEPS = Object.freeze([[55, 0], [35, 6], [18, 14], [0, 26]]);

const BUDGET_RATIO = 0.95;
const MAX_FULL_ENCODES = 4;
const UPGRADE_MARGIN = 1.03;
const SAMPLE = Object.freeze({ windows: 3, windowSeconds: 1, fps: 10 });
const SAMPLE_JOBS = 6;

/**
 * @param {number} quality
 * @returns {number} `cr_threshold` at that quality.
 */
function crThreshold(quality) {
    for (const [floor, threshold] of CR_THRESHOLD_STEPS) if (quality >= floor) return threshold;
    return CR_THRESHOLD_STEPS[CR_THRESHOLD_STEPS.length - 1][1];
}

let interframeEncoder;
/** @returns {Promise<string | null>} */
async function interframeEncoderName() {
    if (interframeEncoder !== undefined) return interframeEncoder;
    if (!(await supportsAnimatedWebp())) interframeEncoder = null;
    else if (await supportsEncoder('libwebp_anim')) interframeEncoder = 'libwebp_anim';
    else interframeEncoder = 'libwebp';
    return interframeEncoder;
}

const argCache = new Map();

/**
 * @param {'intra' | 'inter'} mode
 * @param {number} quality
 * @returns {Promise<string[]>}
 */
async function encoderArgs(mode, quality) {
    const encoder = mode === 'inter' ? await interframeEncoderName() : 'libwebp';
    if (!encoder) throw new Error('this FFmpeg build cannot encode animated WebP with temporal prediction');
    const key = `${encoder}|${mode === 'inter' ? crThreshold(quality) : 'intra'}|${quality}`;
    if (argCache.has(key)) return argCache.get(key);

    const supported = await encoderOptions(encoder);
    const args = ['-c:v', encoder, '-lossless', '0', '-q:v', String(quality)];
    if (supported.has('compression_level')) args.push('-compression_level', String(COMPRESSION_LEVEL));
    if (supported.has('pass')) args.push('-pass', String(ANALYSIS_PASSES));
    if (supported.has('segments')) args.push('-segments', '4');
    if (supported.has('preset')) args.push('-preset', 'photo');
    if (supported.has('sharp_yuv')) args.push('-sharp_yuv', '1');
    if (supported.has('alpha_quality')) args.push('-alpha_quality', '100');
    if (supported.has('cr_threshold')) args.push('-cr_threshold', String(mode === 'inter' ? crThreshold(quality) : 0));
    argCache.set(key, args);
    return args;
}

/**
 * @param {number} fps
 * @returns {string}
 */
function stickerFilter(fps) {
    return `fps=${fps},scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease,` +
        `format=rgba,pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
}

/**
 * @param {string} input
 * @param {string} output
 * @param {{ fps: number, quality: number, duration?: number, mode?: 'intra' | 'inter' }} params
 * @returns {Promise<number>} Size in bytes.
 */
async function encodeWebp(input, output, { fps, quality, duration, mode = 'intra' }) {
    const head = [...(duration ? ['-t', duration.toFixed(3)] : []), '-i', input, '-an'];
    const tail = ['-vf', stickerFilter(fps), '-loop', '0', output];
    const args = await encoderArgs(mode, quality);

    try {
        await runFfmpeg([...head, ...args, ...tail]);
    } catch (error) {
        if (args.length <= 6) throw error;
        log('WARN', `encode failed with tuned options, retrying plainly: ${firstLine(error)}`);
        await runFfmpeg([...head, '-c:v', args[1], '-lossless', '0', '-q:v', String(quality), ...tail]);
    }
    return fs.statSync(output).size;
}

/**
 * @param {number} duration
 * @param {number} [count]
 * @param {number} [windowSeconds]
 */
function sampleWindows(duration, count = SAMPLE.windows, windowSeconds = SAMPLE.windowSeconds) {
    if (duration <= count * windowSeconds) return [{ start: 0, end: duration }];
    return Array.from({ length: count }, (_, i) => {
        const start = ((duration - windowSeconds) * (i + 0.5)) / count;
        return { start, end: start + windowSeconds };
    });
}

/**
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return results;
}

/** @returns {Record<number, number>} */
function fallbackCostTable() {
    return Object.fromEntries(QUALITY_LADDER.map((quality) => [quality, Math.max(900, quality * 42)]));
}

/**
 * @param {string} input
 * @param {string} output
 * @param {number} duration
 * @returns {Promise<Record<string, Record<number, number>>>}
 */
async function measureBytesPerFrame(input, output, duration) {
    const sample = `${output}.sample.mkv`;
    const windows = sampleWindows(duration)
        .map(({ start, end }) => `between(t,${start.toFixed(3)},${end.toFixed(3)})`).join('+');
    try {
        await runFfmpeg([
            '-t', duration.toFixed(3), '-i', input, '-an',
            '-vf', `fps=${SAMPLE.fps},select='${windows}',setpts=N/(${SAMPLE.fps}*TB),` +
                `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease`,
            '-c:v', 'ffv1', sample
        ]);

        const jobs = [];
        for (const mode of ['intra', 'inter']) {
            if (mode === 'inter' && !(await supportsAnimatedWebp())) continue;
            for (const quality of QUALITY_LADDER) jobs.push({ mode, quality });
        }

        const limit = Math.max(1, Math.min(SAMPLE_JOBS,
            os.availableParallelism ? os.availableParallelism() : os.cpus().length));
        let warned = false;
        const measurements = await mapWithConcurrency(jobs, limit, async ({ mode, quality }) => {
            const file = `${output}.${mode}.q${quality}.webp`;
            try {
                const bytes = await encodeWebp(sample, file, { fps: SAMPLE.fps, quality, mode });
                const info = parseWebp(fs.readFileSync(file));
                return { mode, quality, bytes: bytes / Math.max(1, info ? info.frames : 1) };
            } catch (error) {
                if (!warned) {
                    warned = true;
                    log('WARN', `sample encode failed (${mode} q${quality}): ${firstLine(error)}`);
                }
                return { mode, quality, bytes: NaN };
            } finally {
                fs.rmSync(file, { force: true });
            }
        });

        const table = {};
        for (const { mode, quality, bytes } of measurements) {
            if (!Number.isFinite(bytes)) continue;
            (table[mode] ??= {})[quality] = bytes;
        }
        const usable = (mode) => table[mode] && Object.keys(table[mode]).length > 0;
        for (const mode of Object.keys(table)) if (!usable(mode)) delete table[mode];
        if (!usable('intra') && !usable('inter')) {
            log('WARN', 'no usable measurement, using an estimate');
            table.intra = fallbackCostTable();
        }
        return table;
    } finally {
        fs.rmSync(sample, { force: true });
    }
}

/**
 * @param {{ duration: number, bytesPerFrame: Record<number, number>, budgetBytes: number, maxFrames: number }} input
 */
function planEncoding({ duration, bytesPerFrame, budgetBytes, maxFrames }) {
    const allowedFps = FPS_LADDER.filter((fps) => fps * duration <= maxFrames);
    const fpsOptions = allowedFps.length ? allowedFps : [FPS_LADDER[FPS_LADDER.length - 1]];
    const qualities = QUALITY_LADDER.filter((q) => Number.isFinite(bytesPerFrame[q]));
    const predict = (fps, quality) => Math.round(bytesPerFrame[quality] * fps * duration);

    for (const floor of QUALITY_FLOORS) {
        for (const fps of fpsOptions) {
            for (const quality of qualities) {
                if (quality < floor) break;
                const predictedBytes = predict(fps, quality);
                if (predictedBytes <= budgetBytes) return { fps, quality, predictedBytes, fitsBudget: true };
            }
        }
    }
    const fps = fpsOptions[fpsOptions.length - 1];
    for (const quality of qualities) {
        const predictedBytes = predict(fps, quality);
        if (predictedBytes <= budgetBytes) return { fps, quality, predictedBytes, fitsBudget: true };
    }
    const quality = qualities[qualities.length - 1] ?? QUALITY_LADDER[QUALITY_LADDER.length - 1];
    return { fps, quality, predictedBytes: predict(fps, quality), fitsBudget: false };
}

/** @param {{ fps: number, quality: number }} current */
function lighterSetting({ fps, quality }) {
    const lowerQuality = QUALITY_LADDER.find((q) => q < quality);
    const lowerFps = FPS_LADDER.find((f) => f < fps);
    if (lowerQuality !== undefined && quality > 25) return { fps, quality: lowerQuality };
    if (lowerFps !== undefined) return { fps: lowerFps, quality };
    if (lowerQuality !== undefined) return { fps, quality: lowerQuality };
    return null;
}

/** @param {{ quality: number, bytes: number }} current @param {Record<number, number>} table @param {number} maxBytes */
function higherQualityThatFits({ quality, bytes }, table, maxBytes) {
    const higher = [...QUALITY_LADDER].reverse().find((q) => q > quality);
    if (higher === undefined || !table[higher] || !table[quality]) return null;
    return (bytes * table[higher]) / table[quality] <= maxBytes * UPGRADE_MARGIN ? higher : null;
}

/** @returns {Promise<{ encoded: boolean, result: object | null }>} */
async function tryHigherQuality(input, output, duration, current, table, maxBytes, mode) {
    const quality = higherQualityThatFits(current, table, maxBytes);
    if (quality === null) return { encoded: false, result: null };
    const candidate = `${output}.upgrade.webp`;
    try {
        const bytes = await encodeWebp(input, candidate, { fps: current.fps, quality, mode, duration });
        if (bytes > maxBytes) return { encoded: true, result: null };
        fs.renameSync(candidate, output);
        return { encoded: true, result: { fps: current.fps, quality, mode, bytes } };
    } finally {
        fs.rmSync(candidate, { force: true });
    }
}

/**
 * @param {string} input
 * @param {string} output
 * @param {number} duration
 * @param {{ maxBytes: number, maxFrames: number, preferInterframe?: boolean, useCloudinary?: boolean }} limits
 */
async function convertToSticker(input, output, duration, {
    maxBytes, maxFrames, preferInterframe = false, useCloudinary = false
}) {
    const fpsOptions = FPS_LADDER.filter((fps) => fps * duration <= maxFrames);
    const fpsCap = fpsOptions.length ? fpsOptions[0] : FPS_LADDER[FPS_LADDER.length - 1];

    if (useCloudinary) {
        try {
            const result = await cloudinary.encode(input, output, { duration, fps: fpsCap, maxBytes });
            if (result) return result;
        } catch (error) {
            log('WARN', `Cloudinary failed, using the local encoder: ${firstLine(error)}`);
        }
    }

    let encodes = 0;

    if (duration <= SHORT_CLIP_SECONDS && DIRECT_ENCODE.fps * duration <= maxFrames) {
        encodes++;
        const bytes = await encodeWebp(input, output, { ...DIRECT_ENCODE, duration });
        if (bytes <= maxBytes) return { ...DIRECT_ENCODE, bytes, encodes, strategy: 'direct', oversized: false };
    }

    const tables = await measureBytesPerFrame(input, output, duration);
    const order = tables.inter && (preferInterframe || !tables.intra) ? ['inter', 'intra'] : ['intra', 'inter'];
    let last = { fps: FPS_LADDER[0], quality: QUALITY_LADDER[0], mode: order[0], bytes: Infinity };

    for (const mode of order) {
        const table = tables[mode];
        if (!table) continue;
        let attempts = MAX_FULL_ENCODES;
        let setting = planEncoding({ duration, bytesPerFrame: table, budgetBytes: maxBytes * BUDGET_RATIO, maxFrames });
        while (setting && attempts > 0) {
            attempts--;
            encodes++;
            const bytes = await encodeWebp(input, output, { ...setting, mode, duration });
            last = { fps: setting.fps, quality: setting.quality, mode, bytes };
            if (bytes <= maxBytes) {
                const upgraded = await tryHigherQuality(input, output, duration, last, table, maxBytes, mode);
                if (upgraded.encoded) encodes++;
                return { ...(upgraded.result || last), encodes, strategy: 'planned', oversized: false };
            }
            setting = lighterSetting(setting);
        }
    }

    if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
        log('WARN', 'planner produced nothing, encoding a plain fallback');
        encodes++;
        const fps = FPS_LADDER[FPS_LADDER.length - 1];
        const bytes = await encodeWebp(input, output, { fps, quality: 20, mode: 'intra', duration });
        return { fps, quality: 20, mode: 'intra', bytes, encodes, strategy: 'fallback', oversized: bytes > maxBytes };
    }
    return { ...last, encodes, strategy: 'planned', oversized: true };
}

module.exports = {
    STICKER_SIZE, FPS_LADDER, QUALITY_LADDER, QUALITY_FLOORS, COMPRESSION_LEVEL, crThreshold,
    stickerFilter, encodeWebp, sampleWindows, mapWithConcurrency, interframeEncoderName,
    measureBytesPerFrame, planEncoding, lighterSetting, higherQualityThatFits, convertToSticker
};
