export async function separateStems(source, report) {
    const sampleRate = 44100;
    const context = new OfflineAudioContext(2, Math.ceil(source.duration * sampleRate), sampleRate);
    const node = context.createBufferSource();
    node.buffer = source;
    node.connect(context.destination);
    node.start();
    const original = await context.startRendering();
    const left = original.getChannelData(0).slice();
    const right = original.getChannelData(1).slice();
    report('Downloading the separation model on first use (about 172 MB)…');
    const worker = new Worker(new URL('./stems-worker.js?v=1.0.9', import.meta.url), { type: 'module' });
    try {
        const separated = await new Promise((resolve, reject) => {
            worker.onmessage = ({ data }) => {
                if ('status' in data)
                    report(data.status);
                else if ('error' in data)
                    reject(new Error(data.error));
                else
                    resolve(data.vocals);
            };
            worker.onerror = () => reject(new Error('The separation worker could not start in this browser.'));
            worker.postMessage({ left, right }, [left.buffer, right.buffer]);
        });
        const vocals = context.createBuffer(2, original.length, sampleRate);
        const backing = context.createBuffer(2, original.length, sampleRate);
        for (const [channel, track] of [separated.left, separated.right].entries()) {
            if (track.length !== original.length)
                throw new Error('The separated tracks could not be aligned.');
            const input = original.getChannelData(channel);
            const voice = vocals.getChannelData(channel);
            const instruments = backing.getChannelData(channel);
            for (let i = 0; i < input.length; i++) {
                // The backing is what remains after removing the estimated vocals.
                const sample = track[i] ?? 0;
                voice[i] = sample;
                instruments[i] = (input[i] ?? 0) - sample;
            }
        }
        return { vocals, backing };
    }
    finally {
        worker.terminate();
    }
}
export async function mixStems(vocals, backing, vocalLevel, backingLevel) {
    const context = new OfflineAudioContext(2, vocals.length, vocals.sampleRate);
    for (const { buffer, level } of [{ buffer: vocals, level: vocalLevel }, { buffer: backing, level: backingLevel }]) {
        const source = context.createBufferSource();
        const gain = context.createGain();
        source.buffer = buffer;
        gain.gain.value = level;
        source.connect(gain).connect(context.destination);
        source.start();
    }
    const mix = await context.startRendering();
    let peak = 1;
    for (let channel = 0; channel < mix.numberOfChannels; channel++) {
        for (const sample of mix.getChannelData(channel))
            peak = Math.max(peak, Math.abs(sample));
    }
    if (peak > 1) {
        for (let channel = 0; channel < mix.numberOfChannels; channel++) {
            const samples = mix.getChannelData(channel);
            for (let i = 0; i < samples.length; i++)
                samples[i] = (samples[i] ?? 0) / peak;
        }
    }
    return mix;
}
