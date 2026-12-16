// Runs Whisper in a Web Worker so the page stays responsive.
import {
  pipeline,
  Tensor,
  WhisperTextStreamer,
} from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

const SAMPLE_RATE = 16000;
const CHUNK_S = 30;
const STRIDE_S = 5;

let asr = null;      // loaded pipeline
let loadedModel = '';
let forceWasm = false; // set if WebGPU fails at run time
let device = '';

async function hasWebGPU() {
  try {
    return !!(navigator.gpu && (await navigator.gpu.requestAdapter()));
  } catch {
    return false;
  }
}

function load(model, dev) {
  // WebGPU: full-precision encoder (fp16/q4 encoders are less reliable), 4-bit decoder.
  // WASM: 8-bit quantized everywhere to keep download and memory small.
  const dtype = dev === 'webgpu'
    ? { encoder_model: 'fp32', decoder_model_merged: 'q4' }
    : { encoder_model: 'q8', decoder_model_merged: 'q8' };
  return pipeline('automatic-speech-recognition', model, {
    device: dev,
    dtype,
    progress_callback: (p) => {
      if (p.status === 'progress_total') {
        post({ type: 'download', progress: p.progress, loaded: p.loaded, total: p.total });
      }
    },
  });
}

async function getPipeline(model, mobile) {
  if (asr && loadedModel === model) return asr;
  if (asr) { await asr.dispose(); asr = null; }

  // Phones: skip WebGPU. Its larger fp32/q4 weights exceed mobile memory limits
  // (Safari reloads the tab), so use the small 8-bit CPU build instead.
  if (!forceWasm && !mobile && (await hasWebGPU())) {
    try {
      asr = await load(model, 'webgpu');
      device = 'webgpu';
    } catch (err) {
      console.warn('WebGPU failed, falling back to WASM:', err);
    }
  }
  if (!asr) {
    asr = await load(model, 'wasm');
    device = 'wasm';
  }
  loadedModel = model;
  return asr;
}

// Whisper predicts a language token right after <|startoftranscript|>.
// Run one decoder step on the first 30 s and pick the most likely language.
async function detectLanguage(p, audio) {
  const { input_features } = await p.processor(audio.subarray(0, CHUNK_S * SAMPLE_RATE));
  const cfg = p.model.generation_config;
  const sot = new Tensor('int64', [BigInt(cfg.decoder_start_token_id)], [1, 1]);
  const { logits } = await p.model({ input_features, decoder_input_ids: sot });
  const scores = logits.data;
  const offset = scores.length - logits.dims.at(-1); // last position
  let best = null;
  let bestScore = -Infinity;
  for (const [token, id] of Object.entries(cfg.lang_to_id)) {
    const s = scores[offset + id];
    if (s > bestScore) { bestScore = s; best = token; }
  }
  return best.slice(2, -2); // "<|hy|>" -> "hy"
}

function countChunks(samples) {
  const win = CHUNK_S * SAMPLE_RATE;
  const jump = (CHUNK_S - 2 * STRIDE_S) * SAMPLE_RATE;
  let n = 1;
  for (let off = 0; off + win < samples; off += jump) n++;
  return n;
}

async function transcribe({ audio, model, language, mobile }) {
  post({ type: 'status', text: 'Loading model…' });
  const p = await getPipeline(model, mobile);
  post({ type: 'ready', device });

  if (language === 'auto') {
    post({ type: 'status', text: 'Detecting language…' });
    try {
      language = await detectLanguage(p, audio);
    } catch (err) {
      console.error(err);
      throw new Error('Could not auto-detect the language. Pick the language from the list and try again.');
    }
  }
  post({ type: 'language', language });

  const total = countChunks(audio.length);
  let done = 0;
  let partial = 0;
  let shown = 0; // never let the bar move backwards
  const report = () => {
    shown = Math.max(shown, Math.min(99, ((done + partial) / total) * 100));
    post({ type: 'progress', progress: shown });
  };
  const streamer = new WhisperTextStreamer(p.tokenizer, {
    skip_prompt: true,
    callback_function: () => {},
    on_chunk_end: (t) => { partial = Math.min(t / CHUNK_S, 0.95); report(); },
    on_finalize: () => { done = Math.min(done + 1, total - 1); partial = 0; report(); },
  });

  post({ type: 'status', text: 'Transcribing…' });
  report();
  const out = await p(audio, {
    language,
    task: 'transcribe',
    return_timestamps: true,
    chunk_length_s: CHUNK_S,
    stride_length_s: STRIDE_S,
    streamer,
  });

  const duration = audio.length / SAMPLE_RATE;
  const segments = (out.chunks || [{ text: out.text, timestamp: [0, duration] }])
    .map((c) => ({
      start: c.timestamp[0] ?? 0,
      end: c.timestamp[1] ?? duration,
      text: c.text.trim(),
    }))
    .filter((s) => s.text);
  post({ type: 'done', segments, language });
}

function post(msg) { self.postMessage(msg); }

self.onmessage = async (e) => {
  try {
    try {
      await transcribe(e.data);
    } catch (err) {
      if (device !== 'webgpu') throw err;
      // Some GPUs/drivers fail during inference: retry once on the CPU.
      console.warn('WebGPU inference failed, retrying with WASM:', err);
      forceWasm = true;
      await asr?.dispose();
      asr = null;
      await transcribe(e.data);
    }
  } catch (err) {
    console.error(err);
    post({ type: 'error', text: err?.message || String(err) });
  }
};
