'use strict';

/**
 * Locates and runs the FFmpeg / FFprobe binaries.
 *
 * Lookup order for each binary:
 *   1. `FFMPEG_PATH` / `FFPROBE_PATH` environment variables.
 *   2. Next to the running executable (the release bundles ship them there),
 *      either directly or inside an `ffmpeg/` subfolder.
 *   3. The system `PATH`.
 *
 * Every process gets a time limit and is killed when it exceeds it, so a
 * corrupt or unusual input can never leave a conversion running forever.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Per-process time limit in milliseconds. */
let processTimeoutMs = 180_000;

/**
 * Changes the time limit applied to every FFmpeg/FFprobe process.
 *
 * @param {number} ms
 */
function setProcessTimeout(ms) {
    processTimeoutMs = ms;
}

/**
 * Options shared by every spawned process: output buffer, time limit and a
 * forceful kill once it is exceeded.
 *
 * @param {import('node:child_process').ExecFileOptions} [extra]
 */
const processOptions = (extra = {}) => ({
    maxBuffer: MAX_OUTPUT_BYTES, timeout: processTimeoutMs, killSignal: /** @type {const} */ ('SIGKILL'), ...extra
});

/**
 * @param {'ffmpeg' | 'ffprobe'} name
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [executablePath] Path of the running Node binary / bundled executable.
 * @returns {string} Absolute path when a bundled copy exists, otherwise the bare name.
 */
function resolveBinary(name, env = process.env, executablePath = process.execPath) {
    const override = env[`${name.toUpperCase()}_PATH`];
    if (override) return override;

    const fileName = process.platform === 'win32' ? `${name}.exe` : name;
    const baseDir = path.dirname(executablePath);
    for (const candidate of [path.join(baseDir, fileName), path.join(baseDir, 'ffmpeg', fileName)]) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return name;
}

const binaries = { ffmpeg: resolveBinary('ffmpeg'), ffprobe: resolveBinary('ffprobe') };

/**
 * Runs FFmpeg quietly (`-v error`), overwriting outputs (`-y`).
 *
 * @param {string[]} args
 * @param {import('node:child_process').ExecFileOptions} [options]
 */
function runFfmpeg(args, options = {}) {
    return execFileAsync(binaries.ffmpeg, ['-v', 'error', '-y', ...args], processOptions(options));
}

/**
 * Runs FFmpeg returning stdout as a Buffer (used to pipe raw PCM samples).
 *
 * @param {string[]} args
 * @returns {Promise<Buffer>}
 */
async function runFfmpegToBuffer(args) {
    const { stdout } = await execFileAsync(binaries.ffmpeg, ['-v', 'error', '-y', ...args], processOptions({ encoding: 'buffer' }));
    return /** @type {Buffer} */ (stdout);
}

/**
 * Runs FFmpeg with its full log on stderr (needed to read filter reports such as `volumedetect`).
 *
 * @param {string[]} args
 * @returns {Promise<string>} stderr
 */
async function runFfmpegVerbose(args) {
    const { stderr } = await execFileAsync(binaries.ffmpeg, ['-hide_banner', '-nostats', ...args], processOptions());
    return String(stderr);
}

/**
 * Runs FFprobe and parses its JSON output.
 *
 * @param {string[]} args
 * @returns {Promise<any>}
 */
async function runFfprobeJson(args) {
    const { stdout } = await execFileAsync(binaries.ffprobe, ['-v', 'error', ...args, '-of', 'json'], processOptions());
    return JSON.parse(String(stdout));
}

/** `-encoders` output, resolved once. */
let encoderListPromise = null;
/** `-version` output, resolved once. */
let versionPromise = null;
/** Option names reported by each encoder, cached per encoder. */
const encoderOptionsCache = new Map();

/**
 * @returns {Promise<string>} The encoder list of this build (empty when FFmpeg is missing).
 */
function encoderList() {
    encoderListPromise ??= execFileAsync(binaries.ffmpeg, ['-hide_banner', '-encoders'], { maxBuffer: MAX_OUTPUT_BYTES })
        .then(({ stdout }) => String(stdout))
        .catch(() => '');
    return encoderListPromise;
}

/**
 * @returns {Promise<string>} The version banner of this build (empty when FFmpeg is missing).
 */
function ffmpegVersion() {
    versionPromise ??= execFileAsync(binaries.ffmpeg, ['-hide_banner', '-version'], { maxBuffer: MAX_OUTPUT_BYTES })
        .then(({ stdout }) => String(stdout))
        .catch(() => '');
    return versionPromise;
}

/**
 * @param {string} name Encoder name, e.g. `libwebp`.
 * @returns {Promise<boolean>}
 */
async function supportsEncoder(name) {
    return new RegExp(`\\s${name}\\s`).test(await encoderList());
}

/**
 * Names of the AVOptions an encoder accepts, read from `ffmpeg -h encoder=<name>`.
 * Callers use it to pass only options this FFmpeg build actually knows, so a
 * build that renamed or dropped one degrades instead of failing.
 *
 * @param {string} name
 * @returns {Promise<Set<string>>}
 */
async function encoderOptions(name) {
    if (encoderOptionsCache.has(name)) return encoderOptionsCache.get(name);
    const listing = await execFileAsync(binaries.ffmpeg, ['-hide_banner', '-h', `encoder=${name}`], { maxBuffer: MAX_OUTPUT_BYTES })
        .then(({ stdout }) => String(stdout))
        .catch(() => '');
    const options = new Set();
    for (const line of listing.split('\n')) {
        const match = /^\s+-([\w.]+)\s/.exec(line);
        if (match) options.add(match[1]);
    }
    encoderOptionsCache.set(name, options);
    return options;
}

/**
 * Whether this build can write *inter-frame* (temporally predicted) animated
 * WebP: through the dedicated `libwebp_anim` encoder (FFmpeg 6.1-6.4) or with
 * `libwebp` itself (FFmpeg >= 7, where both encoders were merged).
 *
 * @returns {Promise<boolean>}
 */
async function supportsAnimatedWebp() {
    if (await supportsEncoder('libwebp_anim')) return true;
    const major = /ffmpeg version n?(\d+)/i.exec(await ffmpegVersion());
    return major ? Number(major[1]) >= 7 : false;
}

/**
 * Fails early, with an actionable message, when FFmpeg/FFprobe are missing, were
 * built without the encoders the bot needs, or cannot actually write a WebP.
 *
 * @returns {Promise<string>} The FFmpeg version line.
 */
async function assertFfmpegReady() {
    let version;
    try {
        version = (await ffmpegVersion()).split('\n')[0];
        if (!version) throw new Error('missing');
        await execFileAsync(binaries.ffprobe, ['-hide_banner', '-version']);
    } catch {
        throw new Error('FFmpeg/FFprobe not found. Install FFmpeg and make sure both "ffmpeg" and "ffprobe" ' +
            'are on your PATH, or place them next to the executable, or set FFMPEG_PATH and FFPROBE_PATH.');
    }
    const missing = [];
    for (const encoder of ['libwebp', 'libopus']) {
        if (!(await supportsEncoder(encoder))) missing.push(encoder);
    }
    if (missing.length) {
        throw new Error(`Your FFmpeg build lacks the encoder(s): ${missing.join(', ')}. Install a full FFmpeg build.`);
    }

    const probe = path.join(os.tmpdir(), `webp-selftest-${process.pid}.webp`);
    try {
        await execFileAsync(binaries.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi',
            '-i', 'color=c=black:s=512x512:r=15:d=0.3,format=rgba',
            '-c:v', 'libwebp', '-lossless', '0', '-q:v', '40', '-loop', '0', probe]);
        if (!fs.existsSync(probe) || fs.statSync(probe).size === 0) throw new Error('empty output');
    } catch (error) {
        throw new Error('FFmpeg could not write a test WebP here: ' + String(error.message).split('\n')[0]);
    } finally {
        fs.rmSync(probe, { force: true });
    }
    return version;
}

module.exports = {
    binaries, resolveBinary, setProcessTimeout, runFfmpeg, runFfmpegToBuffer, runFfmpegVerbose, runFfprobeJson,
    assertFfmpegReady, supportsEncoder, supportsAnimatedWebp, encoderOptions
};
