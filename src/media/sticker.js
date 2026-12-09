'use strict';

/**
 * Video -> animated WebP sticker (512x512, transparent padding, under 500 KB).
 *
 * Every frame is encoded as a complete picture with FFmpeg's `libwebp` encoder.
 * The animated encoder (`libwebp_anim`) is deliberately not used: to save space
 * it keeps blocks from the previous frame whenever they changed by less than a
 * tolerance that grows as quality drops (about 15 levels per channel at quality
 * 30, 20 at quality 12), which leaves stale blocks all over moving images.
 *
 * The output size is then dominated by one trade-off: frames per second versus
 * per-frame quality. Because frames are independent, the size grows linearly
 * with the frame count and the cost of one frame does not depend on the frame
 * rate, so the final size is predictable from a tiny sample:
 *
 *   1. Cut a short sample (three 1-second windows spread across the clip).
 *   2. Encode the sample once per quality level, in parallel, and measure the
 *      average bytes per frame for each quality.
 *   3. Pick the highest frame rate that still leaves a decent quality inside the
 *      size budget; when no frame rate allows that, keep the lowest frame rate
 *      and the best quality that fits (see {@link planEncoding}). The frame rate
 *      is capped by `maxFrames` so long stickers do not stutter on phones.
 *   4. Encode the full clip once; if it is still too heavy, step down quality
 *      or frame rate and try again. If it came out with room to spare, try one
 *      quality step higher and keep it when it still fits.
 *
 * Short clips (<= 6 s) are first tried with a single high quality encode,
 * which is almost always under the limit.
 *
 * Long clips (up to 60 s) add a third knob: the detail scale. WhatsApp wants a
 * 512x512 canvas, but a 500 KB budget spread over hundreds of frames cannot hold
 * 512x512 of real detail. Encoding a 384 or 256 px picture upscaled to 512 costs
 * far fewer bytes per frame and looks soft but clean, whereas the same bytes
 * spent on full-size frames look blocky. {@link planEncoding} scores every
 * (fps, scale, quality) combination that fits and picks the best one.
 */

const fs = require('node:fs');
const os = require('node:os');
const { runFfmpeg } = require('./ffmpeg');
const { parseWebp } = require('./webp');

const STICKER_SIZE = 512;
const SHORT_CLIP_SECONDS = 6;
const DIRECT_ENCODE = Object.freeze({ fps: 30, quality: 55, scale: STICKER_SIZE, anim: true });


/** Frame rates considered for long clips, best first. */
const FPS_LADDER = Object.freeze([30, 24, 20, 15, 12, 10, 8, 6, 5, 4]);
/**
 * Internal picture sizes considered for long clips, best first. Frames are
 * scaled to this size and then upscaled to fill the 512x512 canvas.
 */
const SCALE_LADDER = Object.freeze([512, 384, 256]);
/**
 * How much each knob is worth when choosing between combinations that fit.
 * Every doubling of fps, of picture size (relative to 256) or of quality adds
 * this many points. Tune these if you prefer smoother motion or sharper frames.
 */
const SCORE_WEIGHTS = Object.freeze({ fps: 1.2, scale: 1.3, quality: 0.9 });
/** libwebp quality levels (0-100) sampled for long clips, best first. */
const QUALITY_LADDER = Object.freeze([75, 60, 45, 30, 20, 12, 6, 2]);
/**
 * Minimum quality worth trading frames for, relaxed in order. The planner first
 * looks for the highest fps that fits with quality >= 30, then >= 12.
 */
const QUALITY_FLOORS = Object.freeze([30, 12, 0]);

/**
 * libwebp effort (0-6). Level 4 produces files within ~2 % of level 6 at the
 * same quality while being many times faster, so it is used for every encode.
 */
const COMPRESSION_LEVEL = 6;

/** Fraction of the 500 KB limit targeted by the prediction (leaves room for estimation error). */
const BUDGET_RATIO = 0.95;
const MAX_FULL_ENCODES = 4;
/** An upgrade is attempted when its predicted size is within this fraction of the limit (the result is verified anyway). */
const UPGRADE_MARGIN = 1.03;
const SAMPLE = Object.freeze({ windows: 3, windowSeconds: 1, fps: 10 });

/**
 * FFmpeg filter chain: resample to `fps`, fit inside `scale`x`scale`, enlarge to
 * fit 512x512 when `scale` is smaller, then centre the picture on a transparent
 * 512x512 canvas.
 *
 * @param {number} fps
 * @param {number} [scale] Internal picture size (512 = full detail).
 * @returns {string}
 */
function stickerFilter(fps, scale = STICKER_SIZE) {
    const enlarge = scale < STICKER_SIZE
        ? `,scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease:flags=bicubic`
        : '';
    return `fps=${fps},scale=${scale}:${scale}:force_original_aspect_ratio=decrease:flags=lanczos${enlarge},` +
        `format=rgba,pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
}

/**
 * Encodes `input` (first `duration` seconds) as an animated, looping WebP.
 *
 * @param {string} input
 * @param {string} output
 * @param {{ fps: number, quality: number, scale?: number, duration?: number }} params
 * @returns {Promise<number>} Output size in bytes.
 */
async function encodeWebp(input, output, { fps, quality, scale = STICKER_SIZE, duration, anim = true }) {
    await runFfmpeg([
        ...(duration ? ['-t', duration.toFixed(3)] : []), '-i', input,
        '-an', '-c:v', anim ? 'libwebp_anim' : 'libwebp', '-lossless', '0', '-q:v', String(quality),
        '-compression_level', String(COMPRESSION_LEVEL),
        '-vf', stickerFilter(fps, scale), '-loop', '0', output
    ]);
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
 * Measures the average WebP cost of one frame at every combination of
 * {@link SCALE_LADDER} and {@link QUALITY_LADDER}, using a short lossless sample
 * of the clip.
 *
 * @param {string} input
 * @param {string} output Final sticker path (temporary files are created next to it).
 * @param {number} duration
 * @returns {Promise<Record<number, Record<number, number>>>} scale -> quality -> bytes per frame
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

        const jobs = SCALE_LADDER.flatMap((scale) => QUALITY_LADDER.map((quality) => ({ scale, quality })));
        const limit = Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length);
        const measurements = await mapWithConcurrency(jobs, limit, async ({ scale, quality }) => {
            const file = `${output}.s${scale}q${quality}.webp`;
            try {
                const bytes = await encodeWebp(sample, file, { fps: SAMPLE.fps, quality, scale });
                const info = parseWebp(fs.readFileSync(file));
                return { scale, quality, perFrame: bytes / Math.max(1, info ? info.frames : 1) };
            } finally {
                fs.rmSync(file, { force: true });
            }
        });

        /** @type {Record<number, Record<number, number>>} */
        const table = {};
        for (const { scale, quality, perFrame } of measurements) (table[scale] ||= {})[quality] = perFrame;
        return table;
    } finally {
        fs.rmSync(sample, { force: true });
    }
}

/**
 * @typedef {object} EncodingPlan
 * @property {number} fps
 * @property {number} quality
 * @property {number} scale
 * @property {number} predictedBytes
 * @property {boolean} fitsBudget Whether the prediction is under the budget.
 */

/**
 * Higher is better. Used only to rank combinations that already fit the budget.
 *
 * @param {{ fps: number, quality: number, scale: number }} c
 * @returns {number}
 */
function scoreSetting({ fps, quality, scale }) {
    return SCORE_WEIGHTS.fps * Math.log2(fps) +
        SCORE_WEIGHTS.scale * Math.log2(scale / SCALE_LADDER[SCALE_LADDER.length - 1]) +
        SCORE_WEIGHTS.quality * Math.log2(Math.max(1, quality));
}

/**
 * Chooses frame rate, picture size and quality for a clip from measured
 * per-frame costs.
 *
 * Every combination allowed by `maxFrames` whose predicted size fits the budget
 * is a candidate. Candidates are looked at in rounds, first requiring quality
 * >= 30, then >= 12, then anything (see {@link QUALITY_FLOORS}); the first round
 * that has a candidate returns its best {@link scoreSetting}. If nothing fits at
 * all, the lowest frame rate, smallest picture and lowest quality are returned
 * with `fitsBudget: false`. Pure function.
 *
 * @param {object} input
 * @param {number} input.duration Clip length in seconds.
 * @param {Record<number, Record<number, number>>} input.bytesPerFrame scale -> quality -> average bytes per frame.
 * @param {number} input.budgetBytes Target size.
 * @param {number} input.maxFrames Upper bound for `fps * duration`.
 * @returns {EncodingPlan}
 */
function planEncoding({ duration, bytesPerFrame, budgetBytes, maxFrames }) {
    const allowedFps = FPS_LADDER.filter((fps) => fps * duration <= maxFrames);
    const fpsOptions = allowedFps.length ? allowedFps : [FPS_LADDER[FPS_LADDER.length - 1]];

    const candidates = [];
    for (const scale of SCALE_LADDER) {
        for (const quality of QUALITY_LADDER) {
            const perFrame = bytesPerFrame[scale] && bytesPerFrame[scale][quality];
            if (!Number.isFinite(perFrame)) continue;
            for (const fps of fpsOptions) {
                const predictedBytes = Math.round(perFrame * fps * duration);
                candidates.push({ fps, quality, scale, predictedBytes, fitsBudget: predictedBytes <= budgetBytes });
            }
        }
    }

    for (const floor of QUALITY_FLOORS) {
        let best = null;
        for (const c of candidates) {
            if (!c.fitsBudget || c.quality < floor) continue;
            if (!best || scoreSetting(c) > scoreSetting(best)) best = c;
        }
        if (best) return best;
    }

    const fps = fpsOptions[fpsOptions.length - 1];
    const scale = SCALE_LADDER[SCALE_LADDER.length - 1];
    const quality = QUALITY_LADDER[QUALITY_LADDER.length - 1];
    const perFrame = bytesPerFrame[scale] && bytesPerFrame[scale][quality];
    const predictedBytes = Number.isFinite(perFrame) ? Math.round(perFrame * fps * duration) : Infinity;
    return { fps, quality, scale, predictedBytes, fitsBudget: false };
}

/**
 * Next, lighter setting to try after an encode came out too big: lower the
 * quality while it is still above 12, then shrink the picture, then lower the
 * frame rate, then squeeze the quality to the bottom. Returns `null` when
 * nothing lighter is left.
 *
 * @param {{ fps: number, quality: number, scale: number }} current
 * @returns {{ fps: number, quality: number, scale: number } | null}
 */
function lighterSetting({ fps, quality, scale }) {
    const lowerQuality = QUALITY_LADDER.find((q) => q < quality);
    const lowerScale = SCALE_LADDER.find((s) => s < scale);
    const lowerFps = FPS_LADDER.find((f) => f < fps);
    if (lowerQuality !== undefined && quality > 12) return { fps, quality: lowerQuality, scale };
    if (lowerScale !== undefined) return { fps, quality, scale: lowerScale };
    if (lowerFps !== undefined) return { fps, quality, scale };
    if (lowerQuality !== undefined) return { fps, quality: lowerQuality, scale };
    return null;
}

/**
 * Quality one step above `quality` whose predicted size, scaled from the size
 * actually obtained, still fits under `maxBytes`. Pure function.
 *
 * @param {{ quality: number, scale: number, bytes: number }} current Result of an encode that fit.
 * @param {Record<number, Record<number, number>>} bytesPerFrame scale -> quality -> average bytes per frame.
 * @param {number} maxBytes
 * @returns {number | null}
 */
function higherQualityThatFits({ quality, scale, bytes }, bytesPerFrame, maxBytes) {
    const costs = bytesPerFrame[scale];
    const higher = [...QUALITY_LADDER].reverse().find((q) => q > quality);
    if (higher === undefined || !costs || !costs[higher] || !costs[quality]) return null;
    const predicted = (bytes * costs[higher]) / costs[quality];
    return predicted <= maxBytes * UPGRADE_MARGIN ? higher : null;
}

/**
 * The plan aims below the limit to absorb estimation errors. When the result
 * left enough room, one more encode at the next quality step is attempted and
 * kept only if it still fits.
 *
 * @returns {Promise<{ encoded: boolean, result: { fps: number, quality: number, scale: number, bytes: number } | null }>}
 */
async function tryHigherQuality(input, output, duration, current, bytesPerFrame, maxBytes) {
    const quality = higherQualityThatFits(current, bytesPerFrame, maxBytes);
    if (quality === null) return { encoded: false, result: null };

    const candidate = `${output}.upgrade.webp`;
    try {
        const bytes = await encodeWebp(input, candidate, { fps: current.fps, quality, scale: current.scale, duration });
        if (bytes > maxBytes) return { encoded: true, result: null };
        fs.renameSync(candidate, output);
        return { encoded: true, result: { fps: current.fps, quality, scale: current.scale, bytes } };
    } finally {
        fs.rmSync(candidate, { force: true });
    }
}

/**
 * @typedef {object} StickerResult
 * @property {number} fps
 * @property {number} quality
 * @property {number} scale Internal picture size before enlarging to 512x512.
 * @property {number} bytes
 * @property {number} encodes Number of full-length encodes performed.
 * @property {'direct' | 'planned'} strategy
 * @property {boolean} oversized True if even the lightest attempt exceeds `maxBytes`.
 */

/**
 * Converts the first `duration` seconds of `input` into a WhatsApp animated sticker.
 *
 * @param {string} input Source video.
 * @param {string} output Destination `.webp`.
 * @param {number} duration Seconds to keep.
 * @param {{ maxBytes: number, maxFrames: number }} limits
 * @returns {Promise<StickerResult>}
 */
async function convertToSticker(input, output, duration, { maxBytes, maxFrames }) {
    let encodes = 0;

    if (duration <= SHORT_CLIP_SECONDS && DIRECT_ENCODE.fps * duration <= maxFrames) {
        encodes++;
        const bytes = await encodeWebp(input, output, { ...DIRECT_ENCODE, duration });
        if (bytes <= maxBytes) return { ...DIRECT_ENCODE, bytes, encodes, strategy: 'direct', oversized: false };
    }

    const bytesPerFrame = await measureBytesPerFrame(input, output, duration);
    /** @type {{ fps: number, quality: number, scale: number } | null} */
    let setting = planEncoding({ duration, bytesPerFrame, budgetBytes: maxBytes * BUDGET_RATIO, maxFrames });
    let last = { fps: setting.fps, quality: setting.quality, scale: setting.scale, bytes: Infinity };

    while (setting && encodes < MAX_FULL_ENCODES + 1) {
        encodes++;
        const bytes = await encodeWebp(input, output, { ...setting, duration });
        last = { fps: setting.fps, quality: setting.quality, scale: setting.scale, bytes };
        if (bytes <= maxBytes) {
            const upgraded = await tryHigherQuality(input, output, duration, last, bytesPerFrame, maxBytes);
            if (upgraded.encoded) encodes++;
            return { ...(upgraded.result || last), encodes, strategy: 'planned', oversized: false };
        }
        setting = lighterSetting(setting);
    }
    return { ...last, encodes, strategy: 'planned', oversized: true };
}

module.exports = {
    STICKER_SIZE, FPS_LADDER, SCALE_LADDER, QUALITY_LADDER, QUALITY_FLOORS, SCORE_WEIGHTS, COMPRESSION_LEVEL,
    stickerFilter, encodeWebp, sampleWindows, mapWithConcurrency,
    measureBytesPerFrame, planEncoding, scoreSetting, lighterSetting, higherQualityThatFits, convertToSticker
};
