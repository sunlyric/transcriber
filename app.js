const $ = (id) => document.getElementById(id);
const SAMPLE_RATE = 16000;
const STORE_KEY = 'transcriber.history';
const RUNNING_KEY = 'transcriber.running';
const MOBILE = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const LANGS = Object.fromEntries([...$('language').options].map((o) => [o.value, o.text]));

let worker = null;
let source = null;   // { file } or { url }
let current = null;  // history entry being shown: { id, name, date, language, segments }

// ---------- Input ----------

function setSource(s, label) {
  source = s;
  $('selected').textContent = s ? label : '';
  $('go').disabled = !s;
}

$('file').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) { $('url').value = ''; setSource({ file: f }, `${f.name} (${formatSize(f.size)})`); }
});

$('url').addEventListener('input', (e) => {
  const v = e.target.value.trim();
  $('file').value = '';
  setSource(/^https?:\/\//i.test(v) ? { url: v } : null, v);
});

const drop = $('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  const f = e.dataTransfer.files[0];
  if (f) { $('url').value = ''; setSource({ file: f }, `${f.name} (${formatSize(f.size)})`); }
});

// ---------- Getting and decoding audio ----------

async function fetchUrl(url) {
  let res;
  try {
    res = await fetch(url);
  } catch {
    throw new Error(
      'This link could not be loaded in the browser. The server most likely blocks access from other websites (CORS). ' +
      'Please download the file to your device and upload it here instead.'
    );
  }
  if (!res.ok) throw new Error(`The link returned an error (HTTP ${res.status}). Check that it points directly to an audio or video file.`);
  const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'audio');
  return { name, buffer: await res.arrayBuffer() };
}

// Decode any format the browser supports and resample to 16 kHz mono.
async function decodeAudio(buffer) {
  const ctx = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(buffer);
  } catch {
    throw new Error(
      'Your browser could not read the audio in this file. Try converting it to mp3 or wav, or try another browser.'
    );
  }
  if (decoded.numberOfChannels === 1) return decoded.getChannelData(0);
  const out = new Float32Array(decoded.length);
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    const ch = decoded.getChannelData(c);
    for (let i = 0; i < ch.length; i++) out[i] += ch[i] / decoded.numberOfChannels;
  }
  return out;
}

// ---------- Transcription ----------

$('go').addEventListener('click', async () => {
  hide('error');
  hide('result');
  $('go').disabled = true;
  show('progress');
  setProgress('Reading file…', 0);
  $('note').hidden = false;

  try {
    const { name, buffer } = source.file
      ? { name: source.file.name, buffer: await source.file.arrayBuffer() }
      : await fetchUrl(source.url);
    setProgress('Decoding audio…', 0);
    const audio = await decodeAudio(buffer);
    if (!audio.length) throw new Error('No audio found in this file.');

    // Remember that a job is running: if the phone runs out of memory,
    // the browser reloads the page and we can explain what happened.
    localStorage.setItem(RUNNING_KEY, $('model').value);
    const { segments, language } = await runWorker({
      audio,
      model: $('model').value,
      language: $('language').value,
      mobile: MOBILE,
    });
    current = {
      id: Date.now().toString(36),
      name,
      date: new Date().toISOString(),
      language,
      segments,
    };
    saveCurrent();
    showResult();
    hide('progress');
  } catch (err) {
    hide('progress');
    showError(err.message);
  } finally {
    localStorage.removeItem(RUNNING_KEY);
    $('go').disabled = !source;
  }
});

function runWorker(job) {
  worker ??= new Worker('worker.js', { type: 'module' });
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'status') setProgress(m.text);
      else if (m.type === 'download') {
        const mb = m.total ? ` (${formatSize(m.loaded)} of ${formatSize(m.total)})` : '';
        setProgress(`Downloading model${mb}…`, m.progress);
      } else if (m.type === 'ready') {
        $('note').textContent = m.device === 'webgpu'
          ? 'Running on your GPU (WebGPU).'
          : 'Running on your CPU (WebAssembly). This can be slow for long files.';
      } else if (m.type === 'language') setProgress(`Language: ${LANGS[m.language] || m.language}. Transcribing…`);
      else if (m.type === 'progress') setProgress(null, m.progress);
      else if (m.type === 'done') resolve(m);
      else if (m.type === 'error') reject(new Error(`Transcription failed: ${m.text}`));
    };
    worker.onerror = (e) => reject(new Error(`The transcription worker crashed${e.message ? `: ${e.message}` : ''}. The file may be too long for this device's memory.`));
    worker.postMessage(job, [job.audio.buffer]);
  });
}

function setProgress(text, pct) {
  if (text) $('status').textContent = text;
  if (pct != null) {
    $('fill').style.width = `${pct}%`;
    $('pct').textContent = `${Math.round(pct)}%`;
  }
}

// ---------- Transcript view and editing ----------

function showResult() {
  const lang = LANGS[current.language] || current.language || '';
  $('title').textContent = current.name + (lang ? ` · ${lang}` : '');
  const box = $('transcript');
  box.replaceChildren(...current.segments.map((s, i) => {
    const row = document.createElement('div');
    row.className = 'seg';
    const t = document.createElement('time');
    t.textContent = clock(s.start);
    const text = document.createElement('div');
    text.contentEditable = 'true';
    text.spellcheck = false;
    text.textContent = s.text;
    text.addEventListener('input', () => {
      current.segments[i].text = text.innerText.trim();
      saveSoon();
    });
    row.append(t, text);
    return row;
  }));
  show('result');
  $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Paste as plain text only.
$('transcript').addEventListener('paste', (e) => {
  e.preventDefault();
  document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
});

$('ts').addEventListener('change', (e) => $('transcript').classList.toggle('ts', e.target.checked));

// ---------- Export ----------

function asText() {
  const ts = $('ts').checked;
  return current.segments.map((s) => (ts ? `[${clock(s.start)}] ` : '') + s.text).join('\n');
}

function asSrt() {
  return current.segments
    .map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.text}\n`)
    .join('\n');
}

$('copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(asText());
  flash($('copy'), 'Copied');
});
$('txt').addEventListener('click', () => download(asText(), 'txt'));
$('srt').addEventListener('click', () => download(asSrt(), 'srt'));

function download(text, ext) {
  const base = current.name.replace(/\.[^.]+$/, '') || 'transcript';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  a.download = `${base}.${ext}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- History (localStorage) ----------

const loadHistory = () => {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || []; } catch { return []; }
};

function writeHistory(list) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(list));
  } catch {
    showError('Browser storage is full, so this transcript was not saved. Delete some old ones from History.');
  }
  renderHistory();
}

function saveCurrent() {
  const list = loadHistory().filter((h) => h.id !== current.id);
  list.unshift(current);
  writeHistory(list);
}

let saveTimer;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const list = loadHistory();
    const i = list.findIndex((h) => h.id === current.id);
    if (i >= 0) { list[i] = current; writeHistory(list); }
  }, 500);
}

function renderHistory() {
  const list = loadHistory();
  $('empty').hidden = list.length > 0;
  $('list').replaceChildren(...list.map((h) => {
    const li = document.createElement('li');
    li.innerHTML = '<div class="info"><div class="name"></div><div class="date"></div></div>' +
      '<button class="open">Open</button><button class="del">Delete</button>';
    li.querySelector('.name').textContent = h.name;
    li.querySelector('.date').textContent =
      new Date(h.date).toLocaleString() + (h.language ? ` · ${LANGS[h.language] || h.language}` : '');
    li.querySelector('.open').onclick = () => { current = h; hide('error'); showResult(); };
    li.querySelector('.del').onclick = () => {
      if (current?.id === h.id) { current = null; hide('result'); }
      writeHistory(loadHistory().filter((x) => x.id !== h.id));
    };
    return li;
  }));
}

// ---------- Helpers ----------

function show(id) { $(id).hidden = false; }
function hide(id) { $(id).hidden = true; }
function showError(msg) { $('error').textContent = msg; show('error'); }

function flash(btn, text) {
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => (btn.textContent = old), 1200);
}

function formatSize(bytes) {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

function clock(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function srtTime(sec) {
  const ms = Math.round(sec * 1000);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

// ---------- Start ----------

if (MOBILE) {
  $('model').value = 'Xenova/whisper-base';
  $('model').options[0].text = 'Whisper Small (more accurate, may be too heavy for phones)';
}

const crashed = localStorage.getItem(RUNNING_KEY);
if (crashed) {
  localStorage.removeItem(RUNNING_KEY);
  showError(
    'The last transcription stopped because the browser ran out of memory and reloaded the page. ' +
    (crashed.includes('small') ? 'Try Whisper Base, or ' : 'Try ') +
    'a shorter file, or use a computer with Chrome or Edge.'
  );
}

renderHistory();
