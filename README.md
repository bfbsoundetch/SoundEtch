# SoundEtch

SoundEtch is an audio and podcast recorder/editor that runs completely inside your browser.

Record, upload, edit, and transcribe with no setup and no subscription.

Your media stays yours.

Try it at [soundetch.org](https://soundetch.org).

## Features

- Record your microphone, browser, or computer audio instantly.
- Invite guests to record with you.
- Remove noise, rearrange and find your sound with robust editing tools.
- Upload additional media. Dozens of supported formats.
- Fast, accurate speech-to-text.
- Text-based audio editing.
- Automatic saving; accidentally closing the page won't destroy your progress.
- Optional cloud backup with your DropBox or S3-compatible storage.

## Equalizer

Add **Equalizer** from a track's **Effects** chain or Output's **Audio** chain. SoundEtch EQ lives in
`src/effects/equalizer/soundetch-eq` and replaces the patched WEQ8 dependency.

Four bands each offer **Peak**, **Low shelf**, or **High shelf**, plus frequency and gain; **Q** controls peak width.
Dedicated **High-pass** and **Low-pass** filters offer **12 dB/octave** or **24 dB/octave** Butterworth slopes and
start bypassed. Choose a filter and edit its settings in the left sidebar, or drag its handle; arrow keys adjust
frequency and gain. Changes preview live and support undo/redo, including rapid drag/release gestures.
The response graph and output spectrum use the remaining width and resize with the top panel; the sidebar
scrolls independently when its controls need more height.

If Chrome on macOS misses a mouse release, losing pointer capture saves the last previewed EQ position instead
of reverting it. Escape, canceled pointer gestures, and loss of focus still restore the original settings.

Compatible saved four-band WEQ8 settings retain their settings and automation. Older configurations with active
filters that cannot fit the six-filter design report an error instead of silently discarding or changing those filters.

## Development

Detailed behavior, testing, and deployment documentation lives in [AGENTS.md](AGENTS.md).

## Acknowledgements

SoundEtch stands on the shoulders of many open-source projects. We are grateful to their authors and communities:

### Transcription

- [IBM Granite Speech 5.0 TurboCTC](https://huggingface.co/ibm-granite/granite-speech-5.0-470m-turboctc) — speech-to-text model
- [Silero VAD](https://github.com/snakers4/silero-vad) — voice activity detection
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) — runs the models in the browser
- [fft.js](https://github.com/indutny/fft.js) — fast Fourier transform

### Effects

- [AudioJS Dynamics](https://github.com/audiojs/dynamics) — the De-esser, Limiter, and Gate effects are adapted from it (MIT licensed, by Dmitry Iv)
- [DeepFilterNet](https://github.com/Rikorose/DeepFilterNet) — noise reduction

### Media Import & Export

- [MediaBunny](https://mediabunny.dev/) — media processing, muxing, and encoding
- [web-demuxer](https://github.com/bilibili/web-demuxer) — demultiplexing of imported media files
- [LAME](https://lame.sourceforge.io/) — MP3 encoding (WebAssembly bridge from the MediaBunny project)
- [libFLAC](https://github.com/xiph/flac) — FLAC encoding
- [libopus](https://github.com/xiph/opus) and [libopusenc](https://github.com/xiph/libopusenc) — Opus encoding
- [wasm-audio-resampler](https://github.com/geekuillaume/wasm-audio-resampler) — sample-rate conversion, built on [SoXR](https://sourceforge.net/projects/soxr/)

### Audio Engine & Connectivity

- [@descript/web-audio-js](https://github.com/descriptinc/web-audio-js) — offline audio rendering
- [ringbuf.js](https://github.com/padenot/ringbuf.js) — real-time audio streaming between threads
- [PeerJS](https://peerjs.com/) — peer-to-peer connectivity

### Analysis

- [TF3RDL](https://ko-fi.com/tf3rdl) — spectrum analysis

The web-demuxer package is used via a patched fork. Full license texts: [Third-party notices](public/THIRD_PARTY_NOTICES.txt).
