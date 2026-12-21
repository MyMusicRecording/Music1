import { enhance, makeMusic, wav, wavSummary } from './audio.js';
import { connectCloud, uploadClip, remoteClips, downloadClip, renameCloudClip, deleteCloudClip, uploadLimit } from './cloud.js';
import { mixStems, separateStems } from './stems.js';
function $(id) {
    const element = document.getElementById(id);
    if (!element)
        throw new Error('Missing studio element: ' + id);
    return element;
}
const player = new Audio();
const clips = [];
let selected;
let audioContext;
let recorder;
let liveStream;
let analyzer;
let started = 0;
let playbackUrl;
let accountUser = null;
let busy = false;
let editingClip = false;
const processing = {
    enhance: { button: 'Enhance clip', status: 'Enhancing audio…' },
    voice: { button: 'Reduce noise', status: 'Loading noise reduction…' },
    pitch: { button: 'Tune singing', status: 'Loading singing pitch tools…' },
    music: { button: 'Generate music', status: 'Composing music…' },
};
let mode = 'enhance';
let peaks = [];
const db = new Promise((resolve, reject) => {
    const request = indexedDB.open('sound-notes', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('clips', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});
db.catch(() => { });
async function storage(action, write = false) {
    const database = await db;
    return new Promise((resolve, reject) => {
        const transaction = database.transaction('clips', write ? 'readwrite' : 'readonly');
        const request = action(transaction.objectStore('clips'));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(transaction.error);
    });
}
const format = (seconds) => {
    const whole = Math.max(0, Math.floor(seconds || 0));
    return [Math.floor(whole / 60), whole % 60].map(value => String(value).padStart(2, '0')).join(':');
};
const status = (message) => { $('status').textContent = message; };
const processStatus = (message) => { $('process-status').textContent = message; };
const stemStatus = (message) => { $('stem-status').textContent = message; };
let stemMix;
let mixUrl;
function clearMixPreview() {
    const preview = $('mix-player');
    preview.pause();
    preview.hidden = true;
    preview.removeAttribute('src');
    preview.load();
    if (mixUrl)
        URL.revokeObjectURL(mixUrl);
    mixUrl = undefined;
}
function controls() {
    $('record').disabled = busy;
    $('import').disabled = busy || !!recorder;
    $('play').disabled = !selected || busy || !!recorder;
    $('seek').disabled = $('play').disabled;
    $('download').disabled = $('play').disabled;
    $('process').disabled = $('play').disabled;
    $('split-stems').disabled = $('play').disabled;
    const canMix = !!stemMix && clips.includes(stemMix.vocals) && clips.includes(stemMix.backing);
    $('stem-tracks').hidden = !canMix;
    for (const id of ['select-vocals', 'select-backing', 'preview-mix', 'save-mix']) {
        $(id).disabled = !canMix || busy || !!recorder;
    }
}
function renderClips() {
    const visible = clips.filter(clip => !clip.owner || clip.owner === accountUser?.id);
    $('count').textContent = visible.length + (visible.length === 1 ? ' clip' : ' clips');
    if (!visible.length) {
        const empty = document.createElement('p');
        empty.className = 'empty';
        empty.textContent = 'Record or import audio to start your session.';
        $('clips').replaceChildren(empty);
        return;
    }
    $('clips').replaceChildren(...visible.map(clip => {
        const row = document.createElement('div');
        row.className = 'clip';
        row.setAttribute('aria-current', String(clip === selected));
        const button = document.createElement('button');
        button.className = 'clip-select';
        const title = document.createElement('strong');
        title.textContent = clip.name;
        const details = document.createElement('small');
        const location = clip.synced ? ' · Synced' : clip.owner ? ' · Sync pending' : ' · This device';
        details.textContent = new Date(clip.created).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) + ' · ' + format(clip.duration) + location;
        button.append(title, details);
        button.onclick = () => { if (!busy && !recorder)
            select(clip); };
        const actions = document.createElement('div');
        actions.className = 'clip-actions';
        const rename = clipAction('Rename', 'Rename ' + clip.name, () => editClip(clip, 'rename'));
        const download = clipAction('WAV', 'Download WAV for ' + clip.name, () => exportClip(clip));
        const remove = clipAction('×', 'Delete ' + clip.name, () => editClip(clip, 'delete'));
        remove.classList.add('clip-delete');
        actions.append(rename, download, remove);
        row.append(button, actions);
        if (clip.summary) {
            const note = document.createElement('p');
            note.id = 'clip-note-' + clip.id;
            note.className = 'clip-note';
            note.textContent = clip.summary;
            button.setAttribute('aria-describedby', note.id);
            const changes = clipAction('Changes', 'Show or hide changes for ' + clip.name, () => {
                const expanded = row.classList.toggle('clip-note-open');
                changes.setAttribute('aria-expanded', String(expanded));
            });
            changes.setAttribute('aria-expanded', 'false');
            changes.setAttribute('aria-controls', note.id);
            actions.prepend(changes);
            row.append(note);
        }
        return row;
    }));
}
function clipAction(label, description, action) {
    const button = document.createElement('button');
    button.className = 'outline';
    button.textContent = label;
    button.title = description;
    button.setAttribute('aria-label', description);
    button.onclick = action;
    return button;
}
function clearSelection() {
    if (!selected)
        return;
    player.pause();
    player.removeAttribute('src');
    player.load();
    if (playbackUrl)
        URL.revokeObjectURL(playbackUrl);
    playbackUrl = undefined;
    selected = undefined;
    peaks = [];
    $('take-name').textContent = recorder ? 'Recording…' : 'No clip selected';
    updateTime();
}
async function editClip(clip, action) {
    if (busy || recorder)
        return;
    const deleting = action === 'delete';
    const name = deleting ? '' : Array.from(window.prompt('Rename clip', clip.name)?.trim() ?? '').slice(0, 1000).join('');
    if (!deleting && (!name || name === clip.name))
        return;
    if (deleting && !window.confirm('Delete “' + clip.name + '”?' + (clip.owner ? ' This removes the clip from your account and synced devices.' : ' This removes the clip from this device.')))
        return;
    const owner = clip.owner;
    editingClip = busy = true;
    controls();
    try {
        await syncing;
        if (!clips.includes(clip) || (owner && owner !== accountUser?.id))
            return;
        if (owner && (clip.synced || (deleting && clip.blob.size <= uploadLimit))) {
            const client = await ensureCloud();
            if (accountUser?.id !== owner)
                return;
            if (deleting)
                await deleteCloudClip(client, owner, clip.id);
            else
                await renameCloudClip(client, owner, clip.id, name);
        }
        if (deleting) {
            await storage(store => store.delete(clip.id), true);
            clips.splice(clips.indexOf(clip), 1);
            if (selected === clip)
                clearSelection();
            status('Clip deleted.');
        }
        else {
            await storage(store => store.put({ ...clip, name }), true);
            clip.name = name;
            if (selected === clip)
                $('take-name').textContent = name;
            status('Clip renamed.');
        }
    }
    catch {
        status(deleting ? 'Delete did not complete. Check the connection and account delete setup, then try again.' : 'The clip could not be renamed. Try syncing your account and repeat the rename.');
    }
    finally {
        editingClip = busy = false;
        if (!selected && !recorder)
            setAccount(accountUser);
        else {
            controls();
            renderClips();
        }
        if (syncAgain) {
            syncAgain = false;
            syncAccount();
        }
    }
}
function select(clip) {
    player.pause();
    if (playbackUrl)
        URL.revokeObjectURL(playbackUrl);
    playbackUrl = URL.createObjectURL(clip.blob);
    player.src = playbackUrl;
    selected = clip;
    peaks = clip.peaks;
    $('take-name').textContent = clip.name;
    updateTime();
    renderClips();
    controls();
}
async function decode(blob) {
    audioContext ??= new AudioContext();
    return audioContext.decodeAudioData(await blob.arrayBuffer());
}
function waveform(buffer) {
    const result = [];
    const samples = buffer.getChannelData(0);
    for (let bar = 0; bar < 180; bar++) {
        const start = Math.floor(bar * samples.length / 180);
        const end = Math.ceil((bar + 1) * samples.length / 180);
        let peak = 0;
        for (let i = start; i < end; i += Math.max(1, Math.floor((end - start) / 200)))
            peak = Math.max(peak, Math.abs(samples[i] ?? 0));
        result.push(peak);
    }
    return result;
}
async function addClip(name, blob, buffer, owner = accountUser?.id ?? null, report = status, summary) {
    buffer ??= await decode(blob);
    const clip = { id: crypto.randomUUID(), name, blob, created: Date.now(), duration: buffer.duration, peaks: waveform(buffer), owner, ...(summary ? { summary } : {}) };
    clips.unshift(clip);
    if (!owner || owner === accountUser?.id)
        select(clip);
    try {
        await storage(store => store.put(clip), true);
        report('Saved to the session log.');
        if (owner && owner === accountUser?.id)
            syncAccount();
    }
    catch {
        report('Browser storage is unavailable. Download this clip before closing the studio.');
    }
    return clip;
}
function updateTime() {
    $('clock').textContent = format(player.currentTime) + ' / ' + format(selected?.duration);
    $('seek').value = String(selected?.duration ? player.currentTime / selected.duration * 1000 : 0);
}
player.ontimeupdate = updateTime;
player.onloadedmetadata = updateTime;
player.onplay = player.onpause = player.onended = () => {
    $('play').textContent = player.paused ? 'Play' : 'Pause';
    $('play').setAttribute('aria-label', player.paused ? 'Play clip' : 'Pause clip');
};
player.onerror = () => status('This clip could not be played by the browser.');
$('play').onclick = async () => {
    if (!player.paused)
        return player.pause();
    try {
        await player.play();
    }
    catch {
        status('Playback could not start.');
    }
};
$('seek').oninput = () => {
    if (selected && player.readyState)
        player.currentTime = Number($('seek').value) / 1000 * selected.duration;
};
async function exportClip(clip) {
    if (busy || recorder)
        return;
    busy = true;
    controls();
    try {
        const blob = clip.blob.type === 'audio/wav' ? clip.blob : wav(await decode(clip.blob));
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = clip.name.replace(/[<>:"/\\|?*]/g, '_') + '.wav';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
    catch {
        status('WAV export failed.');
    }
    finally {
        busy = false;
        controls();
    }
}
$('download').onclick = () => { if (selected)
    exportClip(selected); };
async function importFile(file) {
    if (!file || busy || recorder)
        return;
    busy = true;
    controls();
    status('Reading audio…');
    try {
        await addClip(file.name.replace(/\.[^.]+$/, '') || file.name, file, undefined, undefined, status, await wavSummary(file));
    }
    catch {
        status('This audio file could not be decoded. Try a WAV or MP3 file.');
    }
    finally {
        busy = false;
        controls();
    }
}
const importButton = $('import');
importButton.onclick = () => $('file').click();
$('file').onchange = () => {
    importFile($('file').files?.[0]);
    $('file').value = '';
};
for (const target of [$('drop'), importButton]) {
    target.ondragover = event => {
        const transfer = event.dataTransfer;
        if (!transfer?.types.includes('Files'))
            return;
        event.preventDefault();
        const canImport = !busy && !recorder;
        target.classList.toggle('drag', canImport);
        transfer.dropEffect = canImport ? 'copy' : 'none';
    };
    target.ondragleave = () => target.classList.remove('drag');
    target.ondrop = event => {
        event.preventDefault();
        target.classList.remove('drag');
        importFile(event.dataTransfer?.files[0]);
    };
}
let analysisSource;
function cleanupRecording() {
    liveStream?.getTracks().forEach(track => track.stop());
    analysisSource?.disconnect();
    liveStream = null;
    analyzer = null;
    analysisSource = null;
    recorder = null;
    $('record').setAttribute('aria-pressed', 'false');
    $('record').querySelector('b').textContent = 'Start recording';
    $('take-name').textContent = selected?.name ?? 'No clip selected';
    updateTime();
    controls();
}
$('record').onclick = async () => {
    if (recorder?.state === 'recording') {
        busy = true;
        controls();
        recorder.stop();
        return;
    }
    busy = true;
    controls();
    player.pause();
    try {
        liveStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioContext ??= new AudioContext();
        await audioContext.resume();
        analyzer = audioContext.createAnalyser();
        analyzer.fftSize = 512;
        analysisSource = audioContext.createMediaStreamSource(liveStream);
        analysisSource.connect(analyzer);
        const chunks = [];
        const owner = accountUser?.id ?? null;
        const take = new MediaRecorder(liveStream);
        recorder = take;
        let failed = false;
        take.ondataavailable = event => { if (event.data.size)
            chunks.push(event.data); };
        take.onerror = () => {
            failed = true;
            cleanupRecording();
            busy = false;
            controls();
            status('Recording failed. Check that your microphone is available.');
        };
        take.onstop = async () => {
            if (failed)
                return;
            busy = true;
            cleanupRecording();
            try {
                const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                await addClip('Recording ' + time, new Blob(chunks, { type: take.mimeType }), undefined, owner);
            }
            catch {
                status('The recording contained no readable audio.');
            }
            finally {
                busy = false;
                controls();
            }
        };
        take.start();
        started = performance.now();
        $('take-name').textContent = 'Recording…';
        $('record').setAttribute('aria-pressed', 'true');
        $('record').querySelector('b').textContent = 'Stop recording';
        status('Microphone recording is active.');
    }
    catch (error) {
        cleanupRecording();
        status(error instanceof DOMException && error.name === 'NotAllowedError' ? 'Allow microphone access in your browser to record.' : 'No usable microphone was available.');
    }
    finally {
        busy = false;
        controls();
    }
};
const noteNames = ['C', 'C♯/D♭', 'D', 'D♯/E♭', 'E', 'F', 'F♯/G♭', 'G', 'G♯/A♭', 'A', 'A♯/B♭', 'B'];
for (const scale of ['major', 'minor']) {
    const group = document.createElement('optgroup');
    group.label = scale === 'major' ? 'Major keys' : 'Minor keys';
    noteNames.forEach((name, index) => group.append(new Option(name + ' ' + scale, index + '-' + scale)));
    $('pitch-key').append(group);
}
const processingTabs = ['enhance', 'voice', 'pitch', 'music'];
for (const tab of processingTabs) {
    $(tab + '-tab').onclick = () => {
        mode = tab;
        for (const option of processingTabs) {
            $(option + '-tab').setAttribute('aria-pressed', String(option === mode));
            $(option + '-panel').hidden = option !== mode;
        }
        $('process').textContent = '✦   ' + processing[mode].button;
    };
}
$('amount').oninput = () => { $('percent').value = $('amount').value + '%'; };
$('process').onclick = async () => {
    const source = selected;
    if (!source || busy || recorder)
        return;
    busy = true;
    player.pause();
    controls();
    const owner = accountUser?.id ?? null;
    const amount = Number($('amount').value);
    const style = $('style').value;
    const strong = $('voice-strength').value === 'strong';
    const pitchKey = $('pitch-key').value;
    const keyLabel = $('pitch-key').selectedOptions[0]?.textContent ?? 'Any key';
    const firm = $('pitch-strength').value === 'firm';
    const task = mode;
    processStatus(processing[task].status);
    try {
        const buffer = await decode(source.blob);
        let output;
        let suffix;
        let summary;
        switch (task) {
            case 'enhance':
                output = await enhance(buffer, amount / 100);
                suffix = ' — enhanced ' + amount + '%';
                summary = 'Basic Audio Workshop · Enhanced at ' + amount + '%.\nReduced low rumble, quiet background noise, and uneven volume. The strength controls how much of the enhanced sound is blended in.';
                break;
            case 'voice': {
                const { cleanVoice } = await import('./voice.js');
                output = await cleanVoice(buffer, strong ? 0.75 : 0.5, percent => processStatus('Reducing noise… ' + percent + '%'));
                suffix = ' — noise reduction (' + (strong ? 'Strong' : 'Balanced') + ')';
                summary = 'Noise Reduction · ' + (strong ? 'Strong' : 'Balanced') + '\nReduced background noise in speech and blended ' + (strong ? '75% cleaned audio with 25% original.' : '50% cleaned audio with 50% original.');
                break;
            }
            case 'pitch': {
                const { tuneSinging } = await import('./pitch.js');
                const tuned = await tuneSinging(buffer, pitchKey, firm ? 1 : 0.6, percent => {
                    processStatus(percent === 100 ? 'Applying pitch correction…' : 'Analyzing singing pitch… ' + percent + '%');
                });
                if (!tuned) {
                    processStatus('No clear notes were detected. Try a clip with one singer and little background music.');
                    return;
                }
                if (!tuned.moments.length) {
                    processStatus('The detected notes are already close to the selected key. No new clip was created.');
                    return;
                }
                output = tuned.output;
                suffix = ' — singing pitch (' + (firm ? 'Firm' : 'Natural') + ')';
                const keySummary = pitchKey === 'chromatic'
                    ? (tuned.detectedKey ? 'Likely key from the singing: ' + tuned.detectedKey + '.' : 'The singing did not suggest one clear key.') + ' Any key still tunes to the nearest available note.'
                    : 'Tuned toward notes in ' + keyLabel + '.';
                const moments = tuned.moments.map(({ time, shift }, i) => {
                    const amount = Math.round(Math.abs(shift) * 100);
                    return (i === 0 ? 'Biggest change, ' : '') + format(time) + ' · ' + (shift > 0 ? 'raised' : 'lowered') +
                        ' the pitch by about ' + amount + '% of the distance between adjacent piano keys.';
                });
                summary = 'Singing Pitch · ' + (firm ? 'Firm' : 'Natural') + '\n' + keySummary +
                    '\nAdjusted pitch across about ' + Math.max(0.1, Math.round(tuned.duration * 10) / 10) +
                    ' seconds in total. The speed and length stayed the same.\n' + moments.join('\n');
                break;
            }
            case 'music':
                output = await makeMusic(buffer, style);
                suffix = ' — ' + style + ' arrangement';
                summary = 'Basic Audio Workshop · ' + style.charAt(0).toUpperCase() + style.slice(1) +
                    ' arrangement\nMade a new instrumental track inspired by the pitch and rhythm of the source clip.';
                break;
        }
        const processed = await addClip(source.name + suffix, wav(output, summary), output, owner, processStatus, summary);
        if (stemMix && task !== 'music') {
            const track = stemMix.vocals === source ? 'vocals' : stemMix.backing === source ? 'backing' : undefined;
            if (track) {
                stemMix[track] = processed;
                clearMixPreview();
                stemStatus('The mix now uses the edited ' + track + '. The earlier version is in the session log.');
            }
        }
    }
    catch {
        processStatus(task === 'voice'
            ? 'Noise reduction failed. Check your connection for the model download, or try a shorter clip.'
            : task === 'pitch'
                ? 'Singing pitch correction failed. Check your connection, or try a shorter clip in a current browser.'
                : 'Processing failed. Try a shorter WAV or MP3 clip.');
    }
    finally {
        busy = false;
        controls();
    }
};
$('split-stems').onclick = async () => {
    const source = selected;
    if (!source || busy || recorder)
        return;
    const owner = accountUser?.id ?? null;
    busy = true;
    player.pause();
    clearMixPreview();
    controls();
    stemStatus('Reading the selected clip…');
    try {
        const { vocals, backing } = await separateStems(await decode(source.blob), stemStatus);
        if (owner !== (accountUser?.id ?? null))
            return;
        const vocalNote = 'Stem separation · Vocals\nIsolated the singing from the original mix.';
        const backingNote = 'Stem separation · Backing\nRemoved the estimated vocals from the original mix.';
        const backingClip = await addClip(source.name + ' — backing', wav(backing, backingNote), backing, owner, status, backingNote);
        if (owner !== (accountUser?.id ?? null))
            return;
        const vocalClip = await addClip(source.name + ' — vocals', wav(vocals, vocalNote), vocals, owner, status, vocalNote);
        if (owner !== (accountUser?.id ?? null))
            return;
        stemMix = { name: source.name, vocals: vocalClip, backing: backingClip };
        $('stem-source').textContent = source.name;
        for (const track of ['vocal', 'backing']) {
            $(`${track}-level`).value = '100';
            $(track + '-value').textContent = '100%';
        }
        stemStatus('Vocals and backing are ready. Select either track to play or edit it.');
    }
    catch (error) {
        console.error('Stem separation failed:', error);
        stemStatus(error instanceof Error ? error.message : 'Could not separate this clip.');
    }
    finally {
        busy = false;
        controls();
    }
};
for (const track of ['vocals', 'backing']) {
    $('select-' + track).onclick = () => {
        if (stemMix) {
            $('mix-player').pause();
            select(stemMix[track]);
            stemStatus('Selected ' + track + '. Use Play or choose a tool above.');
        }
    };
}
for (const track of ['vocal', 'backing']) {
    $(`${track}-level`).oninput = () => {
        $(track + '-value').textContent = $(`${track}-level`).value + '%';
        clearMixPreview();
    };
}
for (const action of ['preview', 'save']) {
    $(action + '-mix').onclick = async () => {
        const current = stemMix;
        if (!current || busy || recorder)
            return;
        const owner = accountUser?.id ?? null;
        const vocalLevel = Number($('vocal-level').value);
        const backingLevel = Number($('backing-level').value);
        busy = true;
        player.pause();
        clearMixPreview();
        controls();
        stemStatus('Mixing vocals and backing…');
        try {
            const [vocals, backing] = await Promise.all([decode(current.vocals.blob), decode(current.backing.blob)]);
            const mix = await mixStems(vocals, backing, vocalLevel / 100, backingLevel / 100);
            if (owner !== (accountUser?.id ?? null))
                return;
            const summary = 'Vocals and backing mix\nVocal volume ' + vocalLevel + '%. Backing volume ' + backingLevel + '%.';
            const blob = wav(mix, summary);
            if (action === 'save') {
                await addClip(current.name + ' — remix', blob, mix, owner, stemStatus, summary);
            }
            else {
                mixUrl = URL.createObjectURL(blob);
                const preview = $('mix-player');
                preview.src = mixUrl;
                preview.hidden = false;
                stemStatus('Mix preview ready.');
            }
        }
        catch (error) {
            console.error('Stem mixing failed:', error);
            stemStatus('Could not mix these tracks. Try again.');
        }
        finally {
            busy = false;
            controls();
        }
    };
}
$('mix-player').onplay = () => player.pause();
player.addEventListener('play', () => $('mix-player').pause());
const canvas = $('wave');
const drawingContext = canvas.getContext('2d');
if (!drawingContext)
    throw new Error('Could not initialize the audio waveform.');
const context = drawingContext;
const liveSamples = new Uint8Array(512);
function draw() {
    const { width, height } = canvas.getBoundingClientRect();
    const ratio = devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    const center = height / 2;
    context.strokeStyle = '#2b5360';
    context.beginPath();
    for (let line = 0; line <= 8; line++) {
        context.moveTo(line * width / 8, 8);
        context.lineTo(line * width / 8, height - 8);
    }
    context.moveTo(0, center);
    context.lineTo(width, center);
    context.stroke();
    if (analyzer) {
        analyzer.getByteTimeDomainData(liveSamples);
        $('clock').textContent = format((performance.now() - started) / 1000);
    }
    const count = Math.max(1, Math.floor(width / 5));
    for (let i = 0; i < count; i++) {
        const index = i / count;
        const amplitude = analyzer ? Math.abs((liveSamples[Math.floor(index * liveSamples.length)] ?? 128) - 128) / 45
            : (peaks[Math.floor(index * peaks.length)] ?? 0);
        const bar = Math.max(2, Math.min(height * .88, amplitude * height * .85));
        const played = selected && player.currentTime > index * selected.duration;
        context.fillStyle = analyzer || played ? '#a6eaf0' : selected ? '#5baab8' : '#426e7b';
        context.fillRect(2 + index * width, center - bar / 2, 2, bar);
    }
    requestAnimationFrame(draw);
}
draw();
controls();
const localReady = storage(store => store.getAll()).then(saved => {
    clips.push(...saved.sort((a, b) => b.created - a.created));
    const first = clips.find(clip => !clip.owner);
    if (first && !selected && !recorder && !busy)
        select(first);
    else
        renderClips();
}).catch(() => status('Browser storage is unavailable. Download any clips you want to keep.'));
let cloud;
let cloudOpening;
let syncing;
let syncAgain = false, authBusy = false;
let authMode = 'signin';
const accountNotice = (message) => { $('account-status').textContent = message; };
const redirectTo = new URL('./', location.href).href;
function authView(mode = authMode) {
    authMode = mode;
    const titles = { signin: 'Sign in', signup: 'Create account', reset: 'Reset password', recovery: 'Choose a new password' };
    const showForm = !accountUser || mode === 'recovery';
    const leavingSignIn = !showForm && document.body.classList.contains('auth-required');
    document.body.classList.toggle('auth-required', showForm);
    $('studio-workspace').hidden = showForm;
    $('auth-gate').hidden = !showForm;
    $('account-close').hidden = showForm;
    const dialog = $('account-dialog');
    if (leavingSignIn || (showForm && dialog.matches(':modal')))
        dialog.close();
    if (showForm && !dialog.open)
        dialog.show();
    $('auth-form').hidden = !showForm;
    $('cloud-actions').hidden = showForm;
    $('account-title').textContent = showForm ? titles[mode] : 'Your account';
    $('auth-submit').textContent = mode === 'reset' ? 'Email reset link' : mode === 'recovery' ? 'Save password' : titles[mode];
    $('email-field').hidden = mode === 'recovery';
    $('auth-email').required = mode !== 'recovery';
    $('password-field').hidden = mode === 'reset';
    const password = $('auth-password');
    password.required = mode !== 'reset';
    password.disabled = mode === 'reset';
    password.minLength = mode === 'signin' ? 1 : 8;
    password.autocomplete = mode === 'signin' ? 'current-password' : 'new-password';
    $('auth-switch').hidden = mode === 'recovery';
    $('auth-switch').textContent = mode === 'signin' ? 'Create account' : 'Back to sign in';
    $('auth-reset').hidden = mode !== 'signin';
    $('account-email').textContent = accountUser?.email ?? '';
    $('account').textContent = accountUser ? 'Account' : 'Sign in';
    $('cloud-label').lastChild.textContent = accountUser ? ' Cloud account' : ' Local studio';
    $('sync-local').disabled = !clips.some(clip => !clip.owner) || !!syncing;
}
function setAccount(user) {
    if (user?.id !== accountUser?.id) {
        stemMix = undefined;
        clearMixPreview();
        stemStatus('');
    }
    accountUser = user;
    if (selected?.owner && selected.owner !== user?.id)
        clearSelection();
    if (!selected && !busy && !recorder) {
        const first = clips.find(clip => !clip.owner || clip.owner === user?.id);
        if (first)
            select(first);
    }
    controls();
    renderClips();
    authView();
}
function ensureCloud() {
    cloudOpening ??= connectCloud().then(client => {
        cloud = client;
        cloud.auth.onAuthStateChange((event, session) => {
            setTimeout(async () => {
                await localReady;
                // Ignore a delayed event when another tab has since changed the session.
                const { data } = await client.auth.getSession();
                if ((data.session?.user.id ?? null) !== (session?.user.id ?? null))
                    return;
                if (event === 'PASSWORD_RECOVERY')
                    authMode = 'recovery';
                if (event === 'SIGNED_OUT')
                    authMode = 'signin';
                setAccount(data.session?.user ?? null);
                if (accountUser && authMode !== 'recovery' && ['INITIAL_SESSION', 'SIGNED_IN'].includes(event))
                    syncAccount();
            }, 0);
        });
        return client;
    }).catch(error => {
        cloudOpening = undefined;
        throw error;
    });
    return cloudOpening;
}
function syncAccount() {
    if (!cloud || !accountUser || authMode === 'recovery')
        return;
    if (syncing || editingClip) {
        syncAgain = true;
        return syncing;
    }
    const client = cloud;
    const owner = accountUser.id;
    const active = () => accountUser?.id === owner;
    syncing = (async () => {
        await localReady;
        let failures = 0;
        let oversized = 0;
        accountNotice('Syncing clips…');
        for (const clip of clips.filter(item => item.owner === owner && !item.synced)) {
            if (!active())
                return;
            if (clip.blob.size > uploadLimit) {
                oversized++;
                continue;
            }
            try {
                await uploadClip(client, owner, clip);
                await storage(store => store.put({ ...clip, synced: true }), true);
                clip.synced = true;
            }
            catch {
                failures++;
            }
        }
        const known = new Map(clips.filter(clip => clip.owner === owner).map(clip => [clip.id, clip]));
        const remote = new Set();
        for await (const row of remoteClips(client, owner)) {
            if (!active())
                return;
            remote.add(row.id);
            try {
                const cached = known.get(row.id);
                if (cached) {
                    if (cached.synced && cached.name !== row.name) {
                        await storage(store => store.put({ ...cached, name: row.name }), true);
                        cached.name = row.name;
                        if (selected === cached)
                            $('take-name').textContent = row.name;
                    }
                    continue;
                }
                const clip = await downloadClip(client, owner, row);
                if (!active())
                    return;
                await storage(store => store.add(clip), true);
                clips.push(clip);
            }
            catch {
                failures++;
            }
        }
        if (!active())
            return;
        for (const clip of known.values()) {
            if (!active())
                return;
            if (!clip.synced || remote.has(clip.id))
                continue;
            await storage(store => store.delete(clip.id), true);
            clips.splice(clips.indexOf(clip), 1);
            if (selected === clip)
                clearSelection();
        }
        clips.sort((a, b) => b.created - a.created);
        setAccount(accountUser);
        if (failures)
            accountNotice('Some clips could not sync. They will retry the next time you sync.');
        else if (oversized)
            accountNotice('Sync complete. Clips over 50 MB remain on this device.');
        else
            accountNotice('Clips are up to date.');
    })().catch(() => {
        if (active())
            accountNotice('Sync is unavailable. Check your connection and the Supabase setup, then try Sync now.');
    }).finally(() => {
        syncing = undefined;
        $('sync-now').disabled = false;
        authView();
        renderClips();
        if (syncAgain) {
            syncAgain = false;
            syncAccount();
        }
    });
    $('sync-now').disabled = true;
    $('sync-local').disabled = true;
    return syncing;
}
$('account').onclick = () => {
    authView();
    if (accountUser && !$('account-dialog').open)
        $('account-dialog').showModal();
};
$('account-close').onclick = () => $('account-dialog').close();
$('auth-switch').onclick = () => {
    accountNotice('');
    authView(authMode === 'signin' ? 'signup' : 'signin');
};
$('auth-reset').onclick = () => {
    accountNotice('');
    authView('reset');
};
$('reveal-password').onclick = () => {
    const password = $('auth-password');
    const reveal = password.type === 'password';
    password.type = reveal ? 'text' : 'password';
    $('reveal-password').textContent = reveal ? 'Hide' : 'Show';
    $('reveal-password').setAttribute('aria-pressed', String(reveal));
};
$('auth-form').onsubmit = async (event) => {
    event.preventDefault();
    if (authBusy)
        return;
    authBusy = true;
    $('auth-submit').disabled = true;
    accountNotice('Connecting…');
    const mode = authMode;
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    try {
        const { auth } = await ensureCloud();
        let result;
        if (mode === 'signin')
            result = await auth.signInWithPassword({ email, password });
        else if (mode === 'signup')
            result = await auth.signUp({ email, password, options: { emailRedirectTo: redirectTo } });
        else if (mode === 'reset')
            result = await auth.resetPasswordForEmail(email, { redirectTo });
        else
            result = await auth.updateUser({ password });
        if (result.error)
            throw result.error;
        $('auth-password').value = '';
        authView('signin');
        if (mode === 'reset')
            accountNotice('If the account exists, check your email for a reset link.');
        else if (mode === 'signup' && !('session' in result.data && result.data.session))
            accountNotice('Check your email to confirm your account, then sign in.');
        else if (mode === 'recovery') {
            accountNotice('Password updated.');
            $('account-dialog').close();
            status('Password updated.');
            syncAccount();
        }
        else if ('session' in result.data && result.data.session) {
            const session = result.data.session;
            setAccount(session.user);
            $('account-dialog').close();
        }
    }
    catch (error) {
        accountNotice(error instanceof Error ? error.message : 'Could not connect to Supabase.');
    }
    finally {
        authBusy = false;
        $('auth-submit').disabled = false;
    }
};
$('sign-out').onclick = async () => {
    if (!cloud)
        return;
    $('sign-out').disabled = true;
    try {
        const { error } = await cloud.auth.signOut({ scope: 'local' });
        if (error)
            throw error;
        setAccount(null);
        accountNotice('Signed out on this browser.');
    }
    catch (error) {
        accountNotice(error instanceof Error ? error.message : 'Could not sign out.');
    }
    finally {
        $('sign-out').disabled = false;
    }
};
$('sync-now').onclick = syncAccount;
$('sync-local').onclick = async () => {
    const owner = accountUser?.id;
    if (!owner || syncing)
        return;
    $('sync-local').disabled = true;
    try {
        for (const clip of clips.filter(item => !item.owner && item.blob.size <= uploadLimit)) {
            if (accountUser?.id !== owner)
                return;
            await storage(store => store.put({ ...clip, owner }), true);
            clip.owner = owner;
        }
        renderClips();
        if (accountUser?.id === owner)
            syncAccount();
    }
    catch {
        accountNotice('Some local clips could not be added to your account.');
        renderClips();
        authView();
    }
};
window.addEventListener('online', syncAccount);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden)
        syncAccount();
});
setInterval(() => {
    if (!document.hidden && !syncing)
        syncAccount();
}, 60000);
authView();
ensureCloud().catch(() => { });
