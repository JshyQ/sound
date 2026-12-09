'use strict';

/**
 * Clip audio -> clear Opus/Ogg voice note.
 *
 * The sticker itself cannot carry sound, so the audio is encoded separately and
 * sent next to it. It has no 500 KB cap, so it can be much cleaner than the old
 * 32 kbps default: libopus at `audioKbps` (96 by default), stereo, 48 kHz.
 *
 * Optional EBU R128 loudness normalisation (-16 LUFS) keeps quiet clips audible
 * and stops loud ones from clipping.
 *
 * Accepts both option shapes used in the codebase: `audioKbps`/`audioChannels`/
 * `audioNormalize` (config style) and the older `kbps`/`leadMs` aliases.
 */

const { runFfmpeg, runFfmpegToBuffer } = require('./ffmpeg');

/**
 * Encoding variants. `wav48` is the default; the others exist only for the test
 * command, to compare how clients play each one.
 */
const AUDIO_MODES = Object.freeze(['direct', 'clean', 'wav48', 'wav16', 'voip']);

/** Per-mode encoder settings. */
const MODE_SETTINGS = Object.freeze({
    direct: { application: 'audio', sampleRate: 48000 },
    clean: { application: 'audio', sampleRate: 48000 },
    wav48: { application: 'audio', sampleRate: 48000 },
    wav16: { application: 'audio', sampleRate: 16000 },
    voip: { application: 'voip', sampleRate: 48000 }
});

/**
 * Fills in defaults and accepts the legacy option names.
 *
 * @param {{ mode?: string, kbps?: number, audioKbps?: number, audioChannels?: number,
 *           audioNormalize?: boolean, leadMs?: number, audioLeadMs?: number }} [options]
 */
function normalizeOptions(options = {}) {
    const mode = options.mode || 'wav48';
    if (!AUDIO_MODES.includes(mode)) throw new Error(`unknown audio mode "${mode}"`);
    return {
        mode,
        audioKbps: options.audioKbps ?? options.kbps ?? 96,
        audioChannels: options.audioChannels ?? 2,
        audioNormalize: options.audioNormalize ?? true,
        leadMs: options.audioLeadMs ?? options.leadMs ?? 0
    };
}

/**
 * Builds the FFmpeg arguments. `leadMs` skips a few milliseconds into the video:
 * WhatsApp starts the sound slightly after the animation, so this keeps them in
 * sync. `apad` pads short audio and `-t` trims long audio, so the file always
 * lasts exactly `duration`.
 *
 * @param {string} input Source video.
 * @param {string} output Destination `.ogg`.
 * @param {number} duration Seconds to keep.
 * @param {object} [options] See {@link normalizeOptions}.
 * @returns {string[]}
 */
function buildAudioArgs(input, output, duration, options = {}) {
    const { mode, audioKbps, audioChannels, audioNormalize, leadMs } = normalizeOptions(options);
    const { application, sampleRate } = MODE_SETTINGS[mode];
    const seconds = duration.toFixed(3);

    const filters = [];
    if (mode !== 'direct') {
        if (audioNormalize) filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
        // loudnorm works internally at a high sample rate, so always resample last.
        filters.push(`aresample=${sampleRate}:first_pts=0`);
        filters.push(`apad=whole_dur=${seconds}`);
    }

    return [
        ...(mode !== 'direct' && leadMs > 0 ? ['-ss', (leadMs / 1000).toFixed(3)] : []),
        '-i', input,
        '-vn', '-map', '0:a:0',
        ...(filters.length ? ['-af', filters.join(',')] : []),
        '-ac', String(audioChannels), '-ar', String(sampleRate),
        '-c:a', 'libopus', '-b:a', `${audioKbps}k`, '-vbr', 'on', '-application', application,
        '-t', seconds,
        ...(mode === 'direct' ? [] : ['-avoid_negative_ts', 'make_zero', '-map_metadata', '-1']),
        '-f', 'ogg', output
    ];
}

/**
 * Encodes the first `duration` seconds of the audio track of `input`.
 *
 * @param {string} input
 * @param {string} output
 * @param {number} duration
 * @param {object} [options] See {@link normalizeOptions}.
 * @returns {Promise<void>}
 */
async function encodeAudio(input, output, duration, options = {}) {
    await runFfmpeg(buildAudioArgs(input, output, duration, options));
}

/**
 * Reduces signed 16-bit little-endian mono PCM to `bars` loudness values scaled
 * to 0-100 (the loudest bar is always 100). Pure function.
 *
 * @param {Buffer} pcm
 * @param {number} [bars]
 * @returns {Uint8Array}
 */
function waveformFromPcm(pcm, bars = 64) {
    const samples = Math.floor(pcm.length / 2);
    const levels = new Array(bars).fill(0);
    if (samples === 0) return Uint8Array.from(levels);

    const perBar = Math.max(1, Math.floor(samples / bars));
    for (let bar = 0; bar < bars; bar++) {
        const from = bar * perBar;
        const to = Math.min(samples, from + perBar);
        let sum = 0;
        for (let i = from; i < to; i++) sum += Math.abs(pcm.readInt16LE(i * 2));
        levels[bar] = to > from ? sum / (to - from) : 0;
    }
    const peak = Math.max(...levels) || 1;
    return Uint8Array.from(levels.map((v) => Math.round((v / peak) * 100)));
}

/**
 * Decodes an audio file to 8 kHz PCM and computes its waveform.
 *
 * @param {string} file
 * @returns {Promise<Uint8Array>} 64 values between 0 and 100.
 */
async function computeWaveform(file) {
    const pcm = await runFfmpegToBuffer(['-i', file, '-vn', '-f', 's16le', '-ac', '1', '-ar', '8000', '-']);
    return waveformFromPcm(pcm);
}

/** Name the handlers use; same function. */
const extractAudio = encodeAudio;

module.exports = { AUDIO_MODES, normalizeOptions, buildAudioArgs, encodeAudio, extractAudio, waveformFromPcm, computeWaveform };
