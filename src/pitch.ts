const detectorUrl: string = 'https://cdn.jsdelivr.net/npm/pitchy@4.1.0/+esm';
const shifterUrl: string = './signalsmith-offline.mjs?v=1.0.7';
const analysisRate = 12000;
const frameLength = 512;
const hop = 240;
const scales = {major:[0, 2, 4, 5, 7, 9, 11], minor:[0, 2, 3, 5, 7, 8, 10]} as const;
const keyProfiles = {
  major:[6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
  minor:[6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
};
const notes = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];

function estimateKey(counts: number[]): string | undefined {
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total < 100 || counts.filter(count => count >= total * 0.04).length < 4) return;
  const centered = counts.map(count => count - total / 12);
  const size = Math.hypot(...centered);
  const scores = Object.entries(keyProfiles).flatMap(([mode, profile]) => {
    const mean = profile.reduce((sum, weight) => sum + weight, 0) / 12;
    const weights = profile.map(weight => weight - mean);
    const norm = size * Math.hypot(...weights);
    return notes.map((note, root) => ({
      key: note + ' ' + mode,
      score: weights.reduce((sum, weight, i) => sum + weight * (centered[(root + i) % 12] ?? 0), 0) / norm,
    }));
  }).sort((a, b) => b.score - a.score);
  const [best, next] = scores;
  if (best && next && best.score >= 0.65 && best.score - next.score >= 0.08) return best.key;
  return undefined;
}

type StretchNode = AudioWorkletNode & {
  addBuffers(buffers: Float32Array[]): Promise<number>;
  scheduleOffline(changes: {
    active: boolean; input: number; output: number;
    rate: number; semitones: number; formantCompensation: boolean;
  }[]): Promise<unknown>;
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
  const noteCounts = Array.from({length:12}, () => 0);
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
      const pitchClass = ((Math.round(note) % 12) + 12) % 12;
      noteCounts[pitchClass] = (noteCounts[pitchClass] ?? 0) + 1;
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
  if (!changes.length) return {output:input, moments:[], duration:0, detectedKey:undefined};

  progress(100);
  const {numberOfChannels: channels, sampleRate, length} = input;
  const padding = Math.ceil(sampleRate * 0.3);
  const context = new OfflineAudioContext(channels, length + padding, sampleRate);
  const stretch = await createStretch(context, {numberOfInputs:0, numberOfOutputs:1, outputChannelCount:[channels]});
  stretch.connect(context.destination);
  await stretch.addBuffers(Array.from({length:channels}, (_, channel) => input.getChannelData(channel)));
  const lead = Math.min(padding, Math.ceil(await stretch.latency() * sampleRate));
  const start = lead / sampleRate;
  if (changes[0]?.time !== 0) changes.unshift({time:0, shift:0});
  await stretch.scheduleOffline(changes.map(({time, shift}) => ({
    active:true, input:time, output:start + time, rate:1, semitones:shift, formantCompensation:true,
  })));
  const rendered = await context.startRendering();
  const output = context.createBuffer(channels, length, sampleRate);
  for (let channel = 0; channel < channels; channel++) {
    output.getChannelData(channel).set(rendered.getChannelData(channel).subarray(lead, lead + length));
  }
  const moments: typeof changes = [];
  for (const change of [...changes].sort((a, b) => Math.abs(b.shift) - Math.abs(a.shift))) {
    if (change.shift && moments.every(moment => Math.abs(moment.time - change.time) >= 2)) moments.push(change);
    if (moments.length === 5) break;
  }
  const duration = changes.reduce((seconds, change, i) =>
    seconds + (change.shift ? (changes[i + 1]?.time ?? input.duration) - change.time : 0), 0);
  return {output, moments, duration, detectedKey:key === 'chromatic' ? estimateKey(noteCounts) : undefined};
}
