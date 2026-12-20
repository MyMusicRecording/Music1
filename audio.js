export function wav(buffer, summary) {
    const channels = buffer.numberOfChannels;
    const data = new ArrayBuffer(44 + buffer.length * channels * 2);
    const note = summary ? new TextEncoder().encode(summary) : undefined;
    const metadata = note ? new Uint8Array(8 + note.length + note.length % 2) : undefined;
    if (metadata && note) {
        metadata.set([115, 110, 111, 116]); // RIFF application chunk, "snot".
        new DataView(metadata.buffer).setUint32(4, note.length, true);
        metadata.set(note, 8);
    }
    const view = new DataView(data);
    const write = (offset, value) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
    write(0, 'RIFF');
    view.setUint32(4, data.byteLength + (metadata?.length ?? 0) - 8, true);
    write(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, buffer.sampleRate, true);
    view.setUint32(28, buffer.sampleRate * channels * 2, true);
    view.setUint16(32, channels * 2, true);
    view.setUint16(34, 16, true);
    write(36, 'data');
    view.setUint32(40, data.byteLength - 44, true);
    const tracks = Array.from({ length: channels }, (_, i) => buffer.getChannelData(i));
    let offset = 44;
    for (let i = 0; i < buffer.length; i++) {
        for (const track of tracks) {
            const sample = Math.max(-1, Math.min(1, track[i] ?? 0));
            view.setInt16(offset, sample * (sample < 0 ? 32768 : 32767), true);
            offset += 2;
        }
    }
    return new Blob(metadata ? [data, metadata] : [data], { type: 'audio/wav' });
}
export async function wavSummary(blob) {
    if (blob.size < 52)
        return;
    const header = new DataView(await blob.slice(0, 44).arrayBuffer());
    if (header.getUint32(0) !== 0x52494646 || header.getUint32(8) !== 0x57415645 ||
        header.getUint32(36) !== 0x64617461)
        return;
    const offset = 44 + header.getUint32(40, true);
    if (offset + 8 > blob.size)
        return;
    const chunk = new DataView(await blob.slice(offset, offset + 8).arrayBuffer());
    const size = chunk.getUint32(4, true);
    if (chunk.getUint32(0) !== 0x736e6f74 || size > 4096 || offset + 8 + size > blob.size)
        return;
    return new TextDecoder().decode(await blob.slice(offset + 8, offset + 8 + size).arrayBuffer());
}
export async function enhance(input, amount) {
    const channels = input.numberOfChannels;
    const context = new OfflineAudioContext(channels, input.length, input.sampleRate);
    if (!amount)
        return input;
    const source = context.createBufferSource();
    const filter = context.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = 70;
    source.buffer = input;
    source.connect(filter).connect(context.destination);
    source.start();
    const filtered = await context.startRendering();
    const frameSize = Math.max(1, Math.round(input.sampleRate * .02));
    const levels = [];
    const tracks = Array.from({ length: channels }, (_, channel) => filtered.getChannelData(channel));
    for (let start = 0; start < input.length; start += frameSize) {
        const end = Math.min(input.length, start + frameSize);
        let power = 0;
        for (const track of tracks) {
            for (let i = start; i < end; i++)
                power += (track[i] ?? 0) ** 2;
        }
        levels.push(Math.log(1e-9 + power / ((end - start) * channels)));
    }
    const sorted = levels.slice().sort((a, b) => a - b);
    let quiet = sorted[Math.floor(sorted.length * .15)] ?? 0;
    let loud = sorted[Math.floor(sorted.length * .85)] ?? quiet;
    // Fit two energy clusters to this clip, then interpolate gains between frames.
    for (let pass = 0; pass < 8; pass++) {
        let lowSum = 0, lowCount = 0, highSum = 0, highCount = 0;
        for (const level of levels) {
            if (level < (quiet + loud) / 2) {
                lowSum += level;
                lowCount++;
            }
            else {
                highSum += level;
                highCount++;
            }
        }
        if (lowCount)
            quiet = lowSum / lowCount;
        if (highCount)
            loud = highSum / highCount;
    }
    const output = context.createBuffer(channels, input.length, input.sampleRate);
    const normalize = Math.max(.75, Math.min(3, .2 / Math.sqrt(Math.exp(loud))));
    const gains = levels.map(level => loud - quiet < 2 ? 1 : Math.max(.18, Math.sqrt(Math.max(0, 1 - Math.exp(quiet - level)))));
    let peak = 0;
    for (let channel = 0; channel < channels; channel++) {
        const original = input.getChannelData(channel);
        const result = output.getChannelData(channel);
        const wet = filtered.getChannelData(channel);
        for (let i = 0; i < result.length; i++) {
            const frame = Math.floor(i / frameSize);
            const fraction = (i % frameSize) / frameSize;
            const current = gains[frame] ?? 1;
            const gain = current + ((gains[frame + 1] ?? current) - current) * fraction;
            const mixed = (original[i] ?? 0) * (1 - amount) + (wet[i] ?? 0) * gain * normalize * amount;
            result[i] = mixed;
            peak = Math.max(peak, Math.abs(mixed));
        }
    }
    if (peak > 1) {
        for (let channel = 0; channel < channels; channel++) {
            const result = output.getChannelData(channel);
            for (let i = 0; i < result.length; i++)
                result[i] = (result[i] ?? 0) / peak;
        }
    }
    return output;
}
function analyze(input) {
    const samples = input.getChannelData(0);
    const pitches = new Array(12).fill(0);
    const stride = Math.max(1, Math.round(input.sampleRate / 6000));
    const window = Math.round(input.sampleRate * .1);
    let previousEnergy = 0, lastOnset = -1;
    const intervals = [];
    for (let start = 0; start + window < Math.min(samples.length, input.sampleRate * 30); start += window) {
        let energy = 0;
        for (let i = start + stride; i < start + window; i += stride)
            energy += ((samples[i] ?? 0) - (samples[i - stride] ?? 0)) ** 2;
        if (energy > .015 && energy > previousEnergy * 2) {
            const time = start / input.sampleRate;
            if (lastOnset >= 0 && time - lastOnset >= .28 && time - lastOnset <= 1.2)
                intervals.push(time - lastOnset);
            lastOnset = time;
        }
        previousEnergy = energy;
        let best = .64, pitch = -1;
        if (energy < .002)
            continue;
        for (let midi = 43; midi <= 76; midi++) {
            const lag = Math.round(input.sampleRate / (440 * 2 ** ((midi - 69) / 12)));
            let correlation = 0, left = 0, right = 0;
            for (let i = start + lag; i < start + window; i += stride * 2) {
                const a = samples[i] ?? 0, b = samples[i - lag] ?? 0;
                correlation += a * b;
                left += a * a;
                right += b * b;
            }
            const score = correlation / Math.sqrt(left * right + 1e-12) + midi * .00045;
            if (score > best) {
                best = score;
                pitch = midi % 12;
            }
        }
        if (pitch >= 0)
            pitches[pitch] = (pitches[pitch] ?? 0) + best;
    }
    const root = pitches.indexOf(Math.max(...pitches));
    const beat = intervals.sort((a, b) => a - b)[Math.floor(intervals.length / 2)] ?? null;
    return { root, beat, pitches };
}
const phrases = [
    [0, 2, 4, 2, 1, 0, 4, 3, 2, 0], [0, 4, 5, 4, 2, 1, 3, 2, 0],
    [2, 4, 6, 5, 4, 2, 3, 1, 0], [4, 2, 0, 1, 2, 4, 3, 2, 1, 0],
    [0, 1, 3, 4, 6, 5, 3, 2, 4, 0],
];
const transitions = Array.from({ length: 7 }, () => new Array(7).fill(.12));
for (const phrase of phrases) {
    let previous;
    for (const degree of phrase) {
        const weights = previous === undefined ? undefined : transitions[previous];
        if (weights)
            weights[degree] = (weights[degree] ?? .12) + 1;
        previous = degree;
    }
}
export async function makeMusic(input, style) {
    const { root, beat: detected, pitches } = analyze(input);
    const beat = Math.min(.9, Math.max(.43, detected ?? { ambient: .83, lofi: .61, cinematic: .72 }[style]));
    const scale = style === 'cinematic' ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
    const rate = 44100;
    const context = new OfflineAudioContext(2, Math.ceil((32 * beat + 1.5) * rate), rate);
    const bus = context.createDynamicsCompressor();
    bus.connect(context.destination);
    const tone = (midi, type, start, duration, volume, pan) => {
        const voice = context.createOscillator();
        const envelope = context.createGain();
        const panner = context.createStereoPanner();
        voice.type = type;
        voice.frequency.value = 440 * 2 ** ((midi - 69) / 12);
        panner.pan.value = pan;
        envelope.gain.setValueAtTime(.0001, start);
        envelope.gain.exponentialRampToValueAtTime(volume, start + Math.min(.12, duration * .26));
        envelope.gain.exponentialRampToValueAtTime(.0001, start + duration);
        voice.connect(envelope).connect(panner).connect(bus);
        voice.start(start);
        voice.stop(start + duration);
    };
    const chords = style === 'cinematic' ? [0, 5, 2, 6, 0, 3, 5, 6] : [0, 5, 3, 4, 0, 2, 3, 4];
    let degree = 0;
    for (const [bar, chord] of chords.entries()) {
        const start = bar * 4 * beat;
        for (let i = 0; i < 3; i++) {
            const step = chord + 2 * i;
            tone(48 + root + (scale[step % scale.length] ?? 0) + 12 * Math.floor(step / 7), i === 0 ? 'triangle' : 'sine', start + i * .035, beat * 4.4, .064, (i - 1) * .48);
        }
        tone(36 + root + (scale[chord] ?? 0), 'sine', start, beat * 2.4, .16, 0);
        for (let step = 0; step < 4; step++) {
            if (step === 3 && style === 'ambient')
                continue;
            const weights = scale.map((note, next) => {
                const weight = transitions[degree]?.[next] ?? .12;
                const chordTone = [0, 2, 4].includes((next - chord + 7) % 7);
                return weight * (step === 0 && chordTone ? 2.8 : 1) * (1 + .3 * Math.log1p(pitches[(root + note) % 12] ?? 0));
            });
            let draw = Math.random() * weights.reduce((sum, value) => sum + value, 0);
            degree = weights.findIndex(weight => (draw -= weight) <= 0);
            if (degree < 0 || (bar === chords.length - 1 && step >= 2))
                degree = 0;
            const when = start + step * beat;
            const pitch = 60 + root + (scale[degree] ?? 0);
            tone(pitch, style === 'lofi' ? 'triangle' : 'sine', when, beat * 1.3, .12, .15);
            tone(pitch, 'sine', when + beat * .75, beat * 1.45, .033, -.55);
            if (style === 'lofi' && step % 2 === 0)
                tone(27, 'sine', when, .19, .18, 0);
        }
    }
    return context.startRendering();
}
