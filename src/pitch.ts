const detectorUrl: string = 'https://cdn.jsdelivr.net/npm/pitchy@4.1.0/+esm';
const shifterUrl: string = 'https://cdn.jsdelivr.net/npm/signalsmith-stretch@1.3.2/SignalsmithStretch.mjs';
const analysisRate = 12000;
const frameLength = 512;
const hop = 240;
const scales = {major:[0, 2, 4, 5, 7, 9, 11], minor:[0, 2, 3, 5, 7, 8, 10]} as const;

type StretchNode = AudioWorkletNode & {
  addBuffers(buffers: Float32Array[]): Promise<number>;
  schedule(change: {
    active: boolean; input: number; output: number; outputTime: number;
    rate: number; semitones: number; formantCompensation: boolean;
  }): Promise<unknown>;
  latency(): Promise<number>;
};
type CreateStretch = (context: OfflineAudioContext, options: AudioWorkletNodeOptions) => Promise<StretchNode>;

function nearestNote(note: number, key: string) {
  if (key === 'chromatic') return Math.round(note);
  const [root, scale] = key.split('-');
  const degrees = scale === 'minor' ? scales.minor : scales.major;
  let best = Math.round(note);
  let distance = Infinity;
  for (let candidate = Math.floor(note) - 3; candidate <= Math.ceil(note) + 3; candidate++) {
    const degree = ((candidate - Number(root)) % 12 + 12) % 12;
    if (degrees.some(value => value === degree) && Math.abs(candidate - note) < distance) {
      best = candidate;
      distance = Math.abs(candidate - note);
    }
  }
  return best;
}

export async function tuneSinging(input: AudioBuffer, key: string, strength: number, progress: (percent: number) => void) {
  const [{PitchDetector}, {default: createStretch}] = await Promise.all([
    import(detectorUrl) as Promise<typeof import('pitchy')>,
    import(shifterUrl) as Promise<{default: CreateStretch}>,
  ]);
  const analysis = new OfflineAudioContext(input.numberOfChannels, Math.ceil(input.duration * analysisRate), analysisRate);
  const source = analysis.createBufferSource();
  source.buffer = input;
  source.connect(analysis.destination);
  source.start();
  const downsampled = await analysis.startRendering();
  const frame = new Float32Array(frameLength);
  const detector = PitchDetector.forFloat32Array(frameLength);
  const tracks = Array.from({length: downsampled.numberOfChannels}, (_, channel) => downsampled.getChannelData(channel));
  const changes: {time: number; shift: number}[] = [];
  let lastShift = 0;
  let smoothed = 0;
  let voiced = false;
  for (let offset = 0; offset < downsampled.length; offset += hop) {
    let energy = 0;
    for (const track of tracks) {
      let level = 0;
      for (let i = 0; i < frame.length; i++) level += (track[offset + i - frame.length / 2] ?? 0) ** 2;
      if (level > energy) {
        energy = level;
        for (let i = 0; i < frame.length; i++) frame[i] = track[offset + i - frame.length / 2] ?? 0;
      }
    }
    const [pitch, clarity] = energy > 0.001 ? detector.findPitch(frame, analysisRate) : [0, 0];
    if (clarity >= 0.8 && pitch >= 65 && pitch <= 1200) {
      const note = 69 + 12 * Math.log2(pitch / 440);
      const desired = (nearestNote(note, key) - note) * strength;
      smoothed += (desired - smoothed) * (strength < 1 ? 0.4 : 0.7);
      voiced = true;
    } else {
      smoothed = 0;
    }
    if (Math.abs(smoothed - lastShift) > 0.035 || (smoothed === 0 && lastShift !== 0)) {
      changes.push({time:offset / analysisRate, shift:smoothed});
      lastShift = smoothed;
    }
    if ((offset / hop) % 100 === 0) {
      progress(Math.floor(offset / downsampled.length * 100));
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }
  if (!voiced) return null;
  if (!changes.length) return input;

  progress(100);
  const {numberOfChannels: channels, sampleRate, length} = input;
  const padding = Math.ceil(sampleRate * 0.3);
  const context = new OfflineAudioContext(channels, length + padding, sampleRate);
  const stretch = await createStretch(context, {numberOfInputs:0, numberOfOutputs:1, outputChannelCount:[channels]});
  stretch.connect(context.destination);
  await stretch.addBuffers(Array.from({length:channels}, (_, channel) => input.getChannelData(channel)));
  const lead = Math.min(padding, Math.ceil(await stretch.latency() * sampleRate));
  const start = lead / sampleRate;
  const schedule = (time: number, semitones: number) => {
    const output = start + time;
    return stretch.schedule({active:true, input:time, output, outputTime:output, rate:1, semitones, formantCompensation:true});
  };
  const first = changes[0];
  await schedule(0, first?.time === 0 ? first.shift : 0);
  // The worklet drops pre-scheduled entries when another future change is added.
  // Apply each change as the offline render reaches its position instead.
  const updates = changes.filter(change => change.time > 0).map(({time, shift}) =>
    context.suspend(start + time).then(async () => {
      try {
        await schedule(time, shift);
      } finally {
        await context.resume();
      }
    }));
  const [rendered] = await Promise.all([context.startRendering(), ...updates]);
  const output = context.createBuffer(channels, length, sampleRate);
  for (let channel = 0; channel < channels; channel++) {
    output.getChannelData(channel).set(rendered.getChannelData(channel).subarray(lead, lead + length));
  }
  return output;
}
