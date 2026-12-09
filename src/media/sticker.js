'use strict';

/**
 * Video -> animated WebP sticker (512x512, transparent padding, under a byte budget).
 *
 * Two encoders are available and the planner picks between them:
 *
 *  - `intra`  one complete picture per frame with FFmpeg's `libwebp`. Sharpest
 *             per frame, but the size grows strictly with the frame count.
 *  - `inter`  temporal prediction through WebPAnimEncoder (`libwebp_anim`, or
 *             `libwebp` on FFmpeg >= 7). Several times smaller on real footage,
 *             which is the only way 30-60 s clips reach a usable frame rate.
 *
 * `inter` reuses blocks from the previous frame when they barely changed. The
 * tolerance (`cr_threshold`) is what produces the stale-block smearing the
 * all-intra encoder was introduced to avoid, so it is pinned low: 0 at high
 * quality, rising to 32 only at the very bottom of the ladder.
 *
 * Encoder options are read from FFmpeg itself before use (see `encoderArgs`), and
 * an encode that fails with the tuned options is retried with the bare minimum.
 * Builds differ: `libwebp_anim` disappeared in FFmpeg 7, `cr_threshold` and
 * friends are not guaranteed everywhere, and a missing option must not cost a
 * sticker.
 *
 * The final size is predicted from a short sample (three 1-second windows spread
 * across the clip, cut losslessly):
 *
 *   1. Encode the sample once per (encoder, quality) and measure bytes per frame.
 *   2. Ask {@link planEncoding} for the highest frame rate that still leaves an
 *      acceptable quality inside the budget, capped by `maxFrames`.
 *   3. Encode the full clip once and step down while it is too heavy. If it came
 *      out with room to spare, try one quality step higher and keep it if it fits.
 *
 * Short clips (<= 6 s) are first tried with a single high quality intra encode.
 * Whatever happens, the function only returns once a sticker file exists.
 */

const fs = require('node:fs');
const os = require('node:os');
const { log } = require('../logger');
const { runFfmpeg, supportsEncoder, supportsAnimatedWebp, encoderOptions } = require('./ffmpeg');
const { parseWebp } = require('./webp');

const STICKER_SIZE = 512;
const SHORT_CLIP_SECONDS = 6;
const DIRECT_ENCODE = Object.freeze({ fps: 15, quality: 60, mode: 'intra' });

/** Frame rates considered for long clips, best first. */
const FPS_LADDER = Object.freeze([15, 12, 10, 8, 6, 5]);
/** libwebp quality levels (0-100) sampled for long clips, best first. */
const QUALITY_LADDER = Object.freeze([75, 60, 45, 30, 20, 12, 6, 2]);
/**
 * Minimum quality worth trading frames for, relaxed in order. The planner first
 * looks for the highest fps that fits with quality >= 30, then >= 12.
 */
const QUALITY_FLOORS = Object.freeze([30, 12]);

/**
 * libwebp effort (0-6). Level 5 is within ~1 % of level 6 at the same quality
 * while being several times faster, so it is used for every encode.
 */
const COMPRESSION_LEVEL = 5;

/**
 * Block-reuse tolerance of the inter-frame encoder by quality, as
 * `[minimum quality, cr_threshold]` pairs, best first.
 */
const CR_THRESHOLD_STEPS = Object.freeze([[50, 0], [30, 8], [15, 18], [0, 32]]);

/** Fraction of the limit targeted by the prediction (leaves room for estimation error). */
const BUDGET_RATIO = 0.95;
/** Full-length encodes allowed per encoder before giving up on it. */
const MAX_FULL_ENCODES = 4;
/** An upgrade is attempted when its predicted size is within this fraction of the limit (the result is verified anyway). */
const UPGRADE_MARGIN = 1.03;
const SAMPLE = Object.freeze({ windows: 3, windowSeconds: 1, fps: 10 });
/** Parallel sample encodes. */
const SAMPLE_JOBS = 6;

/** Encoder modes, in the order they are measured. */
const MODES = Object.freeze(['intra', 'inter']);

/**
 * @param {number} quality
 * @returns {number} `cr_threshold` used at that quality.
 */
function crThreshold(quality) {
    for (const [floor, threshold] of CR_THRESHOLD_STEPS) if (quality >= floor) return threshold;
    return CR_THRESHOLD_STEPS[CR_THRESHOLD_STEPS.length - 1][1];
}

/**
 * @param {unknown} error
 * @returns {string} First line of the error message, for the log.
 */
function firstLine(error) {
    const message = error instanceof Error ? error.message : String(error);
    return message.split('\n')[0];
}

/** Cached encoder name for inter-frame encoding (`null` when unsupported). */
let interframeEncoder;
/**
 * @returns {Promise<string | null>} Encoder to use for temporal prediction.
 */
async function interframeEncoderName() {
    if (interframeEncoder !== undefined) return interframeEncoder;
    if (!(await supportsAnimatedWebp())) interframeEncoder = null;
    else if (await supportsEncoder('libwebp_anim')) interframeEncoder = 'libwebp_anim';
    else interframeEncoder = 'libwebp'; // FFmpeg >= 7: libwebp *is* the animated encoder
    return interframeEncoder;
}

/** Encoder argument lists already built, keyed by encoder and quality. */
const encoderArgCache = new Map();

/**
 * Argument list for one encode, restricted to the options this FFmpeg build
 * reports for that encoder.
 *
 * @param {'intra' | 'inter'} mode
 * @param {number} quality
 * @returns {Promise<string[]>}
 */
async function encoderArgs(mode, quality) {
    const encoder = mode === 'inter' ? await interframeEncoderName() : 'libwebp';
    if (!encoder) throw new Error('this FFmpeg build cannot encode animated WebP with temporal prediction');
    const key = `${encoder}|${mode === 'inter' ? crThreshold(quality) : 'intra'}|${quality}`;
    if (encoderArgCache.has(key)) return encoderArgCache.get(key);

    const supported = await encoderOptions(encoder);
    const args = ['-c:v', encoder, '-lossless', '0', '-q:v', String(quality)];
    if (supported.has('compression_level')) args.push('-compression_level', String(COMPRESSION_LEVEL));
    if (supported.has('preset')) args.push('-preset', 'photo');
    if (supported.has('sharp_yuv')) args.push('-sharp_yuv', '1');
    if (supported.has('alpha_quality')) args.push('-alpha_quality', '100');
    if (supported.has('cr_threshold')) {
        args.push('-cr_threshold', String(mode === 'inter' ? crThreshold(quality) : 0));
    }
    encoderArgCache.set(key, args);
    return args;
}

/**
 * FFmpeg filter chain: resample to `fps`, fit inside 512x512 keeping the aspect
 * ratio and centre the picture on a transparent 512x512 canvas.
 *
 * @param {number} fps
 * @returns {string}
 */
function stickerFilter(fps) {
    return `fps=${fps},scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease,` +
        `format=rgba,pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
}

/**
 * Encodes `input` (first `duration` seconds) as an animated, looping WebP.
 *
 * @param {string} input
 * @param {string} output
 * @param {{ fps: number, quality: number, duration?: number, mode?: 'intra' | 'inter' }} params
 * @returns {Promise<number>} Output size in bytes.
 */
async function encodeWebp(input, output, { fps, quality, duration, mode = 'intra' }) {
    const head = [...(duration ? ['-t', duration.toFixed(3)] : []), '-i', input, '-an'];
    const tail = ['-vf', stickerFilter(fps), '-loop', '0', output];
    const args = await encoderArgs(mode, quality);

    try {
        await runFfmpeg([...head, ...args, ...tail]);
    } catch (error) {
        if (args.length <= 6) throw error;
        log('WARN', `webp encode failed with the tuned options, retrying plainly: ${firstLine(error)}`);
        await runFfmpeg([...head, '-c:v', args[1], '-lossless', '0', '-q:v', String(quality), ...tail]);
    }
    return fs.statSync(output).size;
}

/**
 * Evenly spread, non-trivial sample windows. Clips shorter than the total
 * sample length are sampled whole.
 *
 * @param {number} duration Clip length in seconds.
 * @param {number} [count]
 * @param {number} [windowSeconds]
 * @returns {{ start: number, end: number }[]}
 */
function sampleWindows(duration, count = SAMPLE.windows, windowSeconds = SAMPLE.windowSeconds) {
    if (duration <= count * windowSeconds) return [{ start: 0, end: duration }];
    return Array.from({ length: count }, (_, i) => {
        const start = ((duration - windowSeconds) * (i + 0.5)) / count;
        return { start, end: start + windowSeconds };
    });
}

/**
 * Runs `fn` over `items` with at most `limit` promises in flight.
 *
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>} Results in input order.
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

/**
 * Rough per-frame costs used when nothing can be measured, so the planner still
 * has data instead of returning an empty plan.
 *
 * @returns {Record<number, number>}
 */
function fallbackCostTable() {
    return Object.fromEntries(QUALITY_LADDER.map((quality) => [quality, Math.max(700, quality * 40)]));
}

/**
 * Measures the average WebP cost of one frame at every quality of
 * {@link QUALITY_LADDER}, for every requested encoder, using a short lossless
 * sample of the clip.
 *
 * @param {string} input
 * @param {string} output Final sticker path (temporary files are created next to it).
 * @param {number} duration
 * @param {readonly string[]} [modes]
 * @returns {Promise<Record<string, Record<number, number>>>} mode -> quality -> bytes per frame
 */
async function measureBytesPerFrame(input, output, duration, modes = MODES) {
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
        for (const mode of modes) {
            if (mode === 'inter' && !(await supportsAnimatedWebp())) continue;
            for (const quality of QUALITY_LADDER) jobs.push({ mode, quality });
        }

        const limit = Math.max(1, Math.min(SAMPLE_JOBS, os.availableParallelism ? os.availableParallelism() : os.cpus().length));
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

        /** @type {Record<string, Record<number, number>>} */
        const table = {};
        for (const { mode, quality, bytes } of measurements) {
            if (!Number.isFinite(bytes)) continue;
            (table[mode] ??= {})[quality] = bytes;
        }
        const usable = (mode) => table[mode] && Object.keys(table[mode]).length > 0;
        for (const mode of Object.keys(table)) if (!usable(mode)) delete table[mode];
        if (!usable('intra') && !usable('inter')) {
            log('WARN', 'no usable size measurement, falling back to an estimate');
            table.intra = fallbackCostTable();
        }
        return table;
    } finally {
        fs.rmSync(sample, { force: true });
    }
}

/**
 * @typedef {object} EncodingPlan
 * @property {number} fps
 * @property {number} quality
 * @property {number} predictedBytes
 * @property {boolean} fitsBudget Whether the prediction is under the budget.
 */

/**
 * Chooses frame rate and quality for a clip from measured per-frame costs.
 *
 * Frame rates allowed by `maxFrames` are tried from highest to lowest, first
 * requiring quality >= 30, then >= 12 (see {@link QUALITY_FLOORS}). The first
 * combination whose predicted size fits the budget wins; within a frame rate the
 * highest fitting quality is used. If even 12 does not fit, the lowest allowed
 * frame rate is used with the best quality that fits, because sharper frames
 * look better than a few extra blurry ones. Pure function.
 *
 * @param {object} input
 * @param {number} input.duration Clip length in seconds.
 * @param {Record<number, number>} input.bytesPerFrame quality -> average bytes per frame.
 * @param {number} input.budgetBytes Target size.
 * @param {number} input.maxFrames Upper bound for `fps * duration`.
 * @returns {EncodingPlan}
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

/**
 * Next, lighter setting to try after an encode came out too big: lower the
 * quality while it is still above 12, then lower the frame rate, then squeeze
 * the quality to the bottom. Returns `null` when nothing lighter is left.
 *
 * @param {{ fps: number, quality: number }} current
 * @returns {{ fps: number, quality: number } | null}
 */
function lighterSetting({ fps, quality }) {
    const lowerQuality = QUALITY_LADDER.find((q) => q < quality);
    const lowerFps = FPS_LADDER.find((f) => f < fps);
    if (lowerQuality !== undefined && quality > 12) return { fps, quality: lowerQuality };
    if (lowerFps !== undefined) return { fps: lowerFps, quality };
    if (lowerQuality !== undefined) return { fps, quality: lowerQuality };
    return null;
}

/**
 * Quality one step above `quality` whose predicted size, scaled from the size
 * actually obtained, still fits under `maxBytes`. Pure function.
 *
 * @param {{ quality: number, bytes: number }} current Result of an encode that fit.
 * @param {Record<number, number>} bytesPerFrame quality -> average bytes per frame.
 * @param {number} maxBytes
 * @returns {number | null}
 */
function higherQualityThatFits({ quality, bytes }, bytesPerFrame, maxBytes) {
    const higher = [...QUALITY_LADDER].reverse().find((q) => q > quality);
    if (higher === undefined || !bytesPerFrame[higher] || !bytesPerFrame[quality]) return null;
    const predicted = (bytes * bytesPerFrame[higher]) / bytesPerFrame[quality];
    return predicted <= maxBytes * UPGRADE_MARGIN ? higher : null;
}

/**
 * The plan aims below the limit to absorb estimation errors. When the result
 * left enough room, one more encode at the next quality step is attempted and
 * kept only if it still fits.
 *
 * @param {string} input
 * @param {string} output
 * @param {number} duration
 * @param {{ fps: number, quality: number, bytes: number }} current
 * @param {Record<number, number>} bytesPerFrame
 * @param {number} maxBytes
 * @param {'intra' | 'inter'} mode
 * @returns {Promise<{ encoded: boolean, result: { fps: number, quality: number, mode: string, bytes: number } | null }>}
 */
async function tryHigherQuality(input, output, duration, current, bytesPerFrame, maxBytes, mode) {
    const quality = higherQualityThatFits(current, bytesPerFrame, maxBytes);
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
 * @typedef {object} StickerResult
 * @property {number} fps
 * @property {number} quality
 * @property {'intra' | 'inter'} mode
 * @property {number} bytes
 * @property {number} encodes Number of full-length encodes performed.
 * @property {'direct' | 'planned' | 'fallback'} strategy
 * @property {boolean} oversized True if even the lightest attempt exceeds `maxBytes`.
 */

/**
 * Converts the first `duration` seconds of `input` into a WhatsApp animated sticker.
 * Returns only once `output` exists and is not empty.
 *
 * @param {string} input Source video.
 * @param {string} output Destination `.webp`.
 * @param {number} duration Seconds to keep.
 * @param {{ maxBytes: number, maxFrames: number, preferInterframe?: boolean }} limits
 * @returns {Promise<StickerResult>}
 */
async function convertToSticker(input, output, duration, { maxBytes, maxFrames, preferInterframe = false }) {
    let encodes = 0;

    if (duration <= SHORT_CLIP_SECONDS && DIRECT_ENCODE.fps * duration <= maxFrames) {
        encodes++;
        const bytes = await encodeWebp(input, output, { ...DIRECT_ENCODE, duration });
        if (bytes <= maxBytes) return { ...DIRECT_ENCODE, bytes, encodes, strategy: 'direct', oversized: false };
    }

    const tables = await measureBytesPerFrame(input, output, duration);
    const order = preferInterframe && tables.inter ? ['inter', 'intra'] : ['intra', 'inter'];
    let last = { fps: FPS_LADDER[0], quality: QUALITY_LADDER[0], mode: order[0], bytes: Infinity };

    for (const mode of order) {
        const table = tables[mode];
        if (!table) continue;
        let attempts = MAX_FULL_ENCODES;
        /** @type {{ fps: number, quality: number } | null} */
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
        log('WARN', 'the planner produced no sticker, encoding a plain fallback');
        encodes++;
        const fps = FPS_LADDER[FPS_LADDER.length - 1];
        const bytes = await encodeWebp(input, output, { fps, quality: 20, mode: 'intra', duration });
        return { fps, quality: 20, mode: 'intra', bytes, encodes, strategy: 'fallback', oversized: bytes > maxBytes };
    }
    return { ...last, encodes, strategy: 'planned', oversized: true };
}

module.exports = {
    STICKER_SIZE, FPS_LADDER, QUALITY_LADDER, QUALITY_FLOORS, COMPRESSION_LEVEL, MODES, crThreshold,
    stickerFilter, encodeWebp, sampleWindows, mapWithConcurrency, interframeEncoderName,
    measureBytesPerFrame, planEncoding, lighterSetting, higherQualityThatFits, convertToSticker
};
