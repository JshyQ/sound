'use strict';

/**
 * Clip audio -> clear Opus/Ogg voice note.
 *
 * The sticker itself cannot carry sound, so the audio is encoded separately and
 * sent next to it. It has no 500 KB cap, which means it can be much cleaner
 * than the old 32 kbps default:
 *
 *   - libopus at `audioKbps` (96 by default), stereo, 48 kHz, tuned for music+speech.
 *   - optional EBU R128 loudness normalisation (-16 LUFS) so quiet clips are
 *     audible and loud ones do not clip.
 */

const { runFfmpeg } = require('./ffmpeg');

/**
 * @param {string} input Source video.
 * @param {string} output Destination `.ogg`.
 * @param {number} duration Seconds to keep.
 * @param {{ audioKbps: number, audioChannels: number, audioNormalize: boolean }} config
 * @returns {string[]} FFmpeg arguments.
 */
function buildAudioArgs(input, output, duration, { audioKbps, audioChannels, audioNormalize }) {
    const filters = [];
    if (audioNormalize) filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
    // loudnorm works internally at a high sample rate, so always resample last.
    filters.push('aresample=48000');

    return [
        '-t', duration.toFixed(3), '-i', input,
        '-vn', '-map', '0:a:0',
        '-af', filters.join(','),
        '-ac', String(audioChannels), '-ar', '48000',
        '-c:a', 'libopus', '-b:a', `${audioKbps}k`, '-vbr', 'on', '-application', 'audio',
        '-f', 'ogg', output
    ];
}

/**
 * Encodes the first `duration` seconds of the audio track of `input`.
 *
 * @param {string} input
 * @param {string} output
 * @param {number} duration
 * @param {{ audioKbps: number, audioChannels: number, audioNormalize: boolean }} config
 * @returns {Promise<void>}
 */
async function encodeAudio(input, output, duration, config) {
    await runFfmpeg(buildAudioArgs(input, output, duration, config));
}

module.exports = { buildAudioArgs, encodeAudio };
