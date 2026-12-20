const modelUrl = 'https://cdn.jsdelivr.net/npm/@shiguredo/rnnoise-wasm@2025.1.5/+esm';
const modelSampleRate = 48000;
const pcmScale = 32768;
let loadingModel;
function loadVoiceModel() {
    loadingModel ??= import(modelUrl)
        .then(({ Rnnoise }) => Rnnoise.load())
        .catch(error => {
        loadingModel = undefined;
        throw error;
    });
    return loadingModel;
}
export async function cleanVoice(input, strength, progress) {
    const model = await loadVoiceModel();
    const channels = input.numberOfChannels;
    const length = Math.ceil(input.duration * modelSampleRate);
    const context = new OfflineAudioContext(channels, length, modelSampleRate);
    const source = context.createBufferSource();
    source.buffer = input;
    source.connect(context.destination);
    source.start();
    const resampled = await context.startRendering();
    const output = context.createBuffer(channels, length, modelSampleRate);
    const frame = new Float32Array(model.frameSize);
    // RNNoise's analysis and model lookahead produce two frames of delay.
    const delay = 2 * frame.length;
    const total = Math.ceil(length / frame.length) + 2;
    for (let channel = 0; channel < channels; channel++) {
        const denoiser = model.createDenoiseState();
        const original = resampled.getChannelData(channel);
        const cleaned = output.getChannelData(channel);
        try {
            for (let block = 0; block < total; block++) {
                const offset = block * frame.length;
                for (let i = 0; i < frame.length; i++) {
                    frame[i] = Math.max(-1, Math.min(1, original[offset + i] ?? 0)) * pcmScale;
                }
                denoiser.processFrame(frame);
                const start = offset - delay;
                if (start >= 0) {
                    const end = Math.min(frame.length, length - start);
                    for (let i = 0; i < end; i++) {
                        const index = start + i;
                        const mixed = (original[index] ?? 0) * (1 - strength) + (frame[i] ?? 0) / pcmScale * strength;
                        cleaned[index] = Math.max(-1, Math.min(1, mixed));
                    }
                }
                if ((block + 1) % 50 === 0) {
                    progress(Math.floor((channel * total + block + 1) / (channels * total) * 100));
                    await new Promise(resolve => setTimeout(resolve, 0));
                }
            }
        }
        finally {
            denoiser.destroy();
        }
    }
    return output;
}
