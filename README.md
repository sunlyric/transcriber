# Transcriber

Turn an audio or video file (mp3, wav, m4a, mp4, webm) into text, entirely in the browser.

**Live:** https://sunlyric.github.io/transcriber/

- Speech recognition: [Whisper](https://github.com/openai/whisper) (multilingual `Xenova/whisper-small` or `Xenova/whisper-base`) via [transformers.js](https://github.com/huggingface/transformers.js), in a Web Worker. Uses WebGPU when available, otherwise WebAssembly.
- Audio is decoded with the Web Audio API and resampled to 16 kHz mono.
- Transcripts (file name, date, edited text) are saved in `localStorage`. No backend, no accounts, no API keys.

## Files

| File | What it does |
| --- | --- |
| `index.html` | The page |
| `style.css` | Styles (light/dark, mobile friendly) |
| `app.js` | File/URL input, audio decoding, transcript editing, exports, history |
| `worker.js` | Loads Whisper, detects language, transcribes in 30 s chunks |

## Run locally

Any static server works, for example `python3 -m http.server` in this folder, then open http://localhost:8000.

## Known limitations

- The model downloads on first use (roughly 250 MB for Small on CPU, about 600 MB on WebGPU; Base is much smaller). It is cached afterwards.
- On phones the app always uses the CPU build and defaults to Whisper Base, because phone browsers (especially Safari on iPhone) reload the tab when a page uses too much memory. Small may still be too heavy on some phones.
- The whole file is decoded in memory. Files over a few hundred MB, or audio longer than about an hour, may crash the tab, especially on phones.
- Without WebGPU, transcription runs on the CPU and can take longer than the audio itself.
- Armenian accuracy is limited: Whisper was trained on little Armenian data, so expect errors, especially with Base.
- Music and songs transcribe poorly: Whisper is trained on speech, and may skip lyrics or repeat lines.
- Links only work when the server allows cross-origin requests (CORS). Otherwise download the file and upload it.
- The browser must be able to decode the file's audio track (for example, Safari may not decode some webm files).
