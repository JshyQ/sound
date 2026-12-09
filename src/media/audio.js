// audio.js
function buildAudioArgs(input, output, duration, { audioKbps = 96, audioChannels = 2, audioNormalize = true, leadMs = 0 } = {}) {
    const filters = [];
    if (audioNormalize) filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
    filters.push(`aresample=48000:first_pts=0`);
    return [
        ...(leadMs > 0 ? ['-ss', (leadMs / 1000).toFixed(3)] : []),
        '-t', duration.toFixed(3), '-i', input,
        '-vn', '-map', '0:a:0', '-af', filters.join(','),
        '-ac', String(audioChannels), '-ar', '48000',
        '-c:a', 'libopus', '-b:a', `${audioKbps}k`, '-vbr', 'on', '-application', 'audio',
        '-map_metadata', '-1', '-f', 'ogg', output
    ];
}
const extractAudio = encodeAudio; // alias the callers already use
const waveformFromPcm = (pcm, bars = 64) => { /* old implementation */ };
const computeWaveform = async (file) => waveformFromPcm(
    await runFfmpegToBuffer(['-i', file, '-vn', '-f', 's16le', '-ac', '1', '-ar', '8000', '-']));
module.exports = { buildAudioArgs, encodeAudio, extractAudio, waveformFromPcm, computeWaveform };
