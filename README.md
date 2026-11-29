# Audio Bitrate Probe

A Manifest V3 Chrome extension for real-time audio bitrate telemetry, **EBU R128 / ITU-R BS.1770-4** broadcast loudness metering, stereo phase analysis, **Zero-Pad Bit-Depth** forensics, binary container inspection, and high-resolution spectral verification (**FFT + Waterfall**) — styled after native Win32 / foobar2000 dark interfaces.

## Features

### Layer 1: Stream Telemetry, Binary Magic-Bytes Parser & Bit-Depth Forensics

* **Media Source Extensions (MSE) Hook:** Intercepts `MediaSource.prototype.addSourceBuffer` and `appendBuffer` in the `MAIN` world to measure compressed audio chunk sizes and durations prior to browser decoding, filtering out seek and micro-buffer spikes.
* **Direct, HLS & Local File Support:** Detects non-MSE `<audio>` / `<video>` elements, detached `new Audio()` instances, HTTP headers (`Content-Length`, `Content-Range`, `icy-br`), HLS (`.m3u8`) manifests, and local `file://` audio files.
* **Extensible Pure JS Magic-Bytes & Container Parser (7 Format Families):**
  * **FLAC (`fLaC`):** Reads `STREAMINFO` (bit depth, sample rate, channels, original MD5) and `VORBIS_COMMENT` (Title, Artist, Album, Encoder/Vendor string).
  * **WAV / RIFF (`RIFF....WAVE`):** Parses `fmt ` (PCM / IEEE Float / Extensible), `LIST/INFO` tags (`INAM`, `IART`, `IPRD`, `ISFT`), and performs raw PCM `data` chunk bit-depth inspection.
  * **Ogg (`OggS`):** Distinguishes **Opus** (`OpusHead` + `OpusTags`), **Vorbis** (`\x01vorbis` + `\x03vorbis`), and **Ogg FLAC** (`\x7fFLAC`).
  * **WebM / Matroska (EBML `0x1A45DFA3`):** Extracts authoritative `CodecID` (`A_OPUS`, `A_VORBIS`, `A_FLAC`, `A_ALAC`, `A_AAC`, `A_MPEG/L3`, `A_AC3`, `A_EAC3`, `A_PCM`) alongside `WritingApp` / `MuxingApp`.
  * **MP4 / M4A / MOV (`ftyp`):** Inspects `stsd` sample entries (`alac` with bit depth & sample rate, `dfLa` FLAC, `Opus`, `mp4a` AAC, `ac-3`/`ec-3`) and iTunes `ilst` metadata (`©nam`, `©ART`, `©alb`, `©too`).
  * **MP3 (`ID3` v2.3/v2.4 & MPEG Sync `0xFFE0`):** Parses ID3 text frames (`TIT2`, `TPE1`, `TALB`, `TSSE`), MPEG frame headers, and `LAME` / `Lavf` encoder signatures.
  * **AIFF / AIFC (`FORM....AIFF`):** Decodes `COMM` channels, bit depth, and 80-bit IEEE extended sample rate.
  * **Verified Codec Priority:** Authoritative binary magic bytes override URL/extension guesses, and URL fallback inspects only MIME types and final file extensions (immune to parent directory names such as `/FLAC/`).
* **Zero-Pad Bit-Depth Verification:**
  * **WAV:** Performs bitwise OR trailing-zero analysis directly on raw integer PCM samples in the `data` chunk to compute exact **Effective Bit Depth**.
  * **FLAC (24-bit):** Verifies integer quantization grid alignment ($2^{23}$) on native-rate decoded samples to detect 16-bit audio zero-padded into a 24-bit container.
  * **Visual Badges:** Displays verified true bit depth (e.g., `24/24-bit`) in green or highlights zero-padded upscales (e.g., `16→24 PAD`) with an alert badge and verdict warning.
* **Live Bitrate Metrics & 12-Segment History Chart:** Displays codec (`FLAC`, `ALAC`, `WAV`, `AIFF`, `AAC-LC`, `HE-AAC`, `Opus`, `Vorbis`, `MP3`, `HLS`), Rolling Average, Instant chunk bitrate, Peak bitrate, MIME type, Encoder info, toolbar badge indicators, and a smooth Canvas bar chart with hover inspection and automatic track-change resets via `navigator.mediaSession`.

### Layer 2: Real-Time Spectral, Stereo & EBU R128 Broadcast Loudness Analysis

* **Selectable FFT Window Size (`512`–`16384` pts):** Switch seamlessly between `512`, `1024`, `2048`, `4096` (default), `8192`, and `16384` points during live playback without clearing the running spectrogram, sample timer, or loudness accumulators — automatically resampling the Max-Hold envelope with narrow-bin gain compensation.
* **Linear & 31-Band Logarithmic Modes (`LIN` / `LOG`):** Toggle between a linear frequency axis (`0 kHz` to Nyquist) for pinpointing high-frequency cutoffs and a standard ISO 31-band 1/3-octave RTA (`20 Hz` to `20 kHz`).
* **Stereo `L / R` & Phase Correlation Meter (Mono-Safe):** Routes audio through an explicit 2-channel upmix bus before `ChannelSplitterNode(2)` so Mono streams populate both Left and Right bars evenly ($\Phi = +1.00$), alongside real-time Stereo Phase Correlation ($\Phi \in [-1.0, +1.0]$).
* **Full EBU R128 / ITU-R BS.1770-4 Loudness Suite (Popup & Dashboard):**
  * Dual-stage K-weighting filter chain tracking **Integrated (`I`)**, **Short-Term 3s / Max Short-Term (`S` / `MaxS`)**, and **Momentary 400ms / Max Momentary (`M` / `MaxM`)** loudness in **LUFS**.
  * **Loudness Range (`LRA` in `LU`):** Calculated per EBU Tech 3342 using dual-gated 3-second blocks (`-70 LUFS` absolute / `-20 LU` relative, 10th to 95th percentile).
  * **Peak-to-Loudness Ratio (`PLR` in `dB`):** Real-time and full-track dynamic headroom metric ($\text{PLR} = \text{Max True Peak} - \text{Integrated LUFS}$).
  * **4x Oversampled True Peak (`dBTP`) & Crest Factor (`DR`):** Catmull-Rom cubic interpolation inter-sample peak detector with clipping alerts.
* **Time-Calibrated Waterfall Spectrogram (Spek / foobar2000-Style):**
  * Synchronized `30 cols/sec` timeline across the Offscreen ring buffer (`540` cols = `18.0s`), Popup (`420` cols = `14.0s`), and Dashboard (`540` cols = `18.0s`) so reopening the Popup or Dashboard hydrates the full window with zero blank gaps or timestamp drift.
  * High-contrast perceptual gamma curve ($\gamma = 0.72$), `-24 dB` ceiling, 1px vertical harmonic body thickening, 5 selectable color palettes (`Inferno`, `Foobar`, `Spek`, `Viridis`, `Mono`), adjustable dynamic noise floors (`-90 dB`, `-105 dB`, `-120 dB`), and an interactive crosshair HUD.
* **Precision Cutoff & Cross-Layer Authenticity Verification:**
  * Combines FFT bin-width noise-floor compensation (keeping Hi-Res `96 kHz` / `192 kHz` cutoffs consistent across FFT sizes) with narrow-window (`450 Hz`) brickwall cliff detection ($\ge 24\text{ dB}$ drop) and visible `-99.5 dB` peak-edge alignment.
  * Keeps Live Capture (`POPUP`) and Offline (`FULL SCAN`) cutoffs tightly synchronized on both brickwall lossy codecs (e.g., `Opus ~20.1 kHz`) and smooth full-bandwidth lossless tracks (`48 kHz ~23.4–23.8 kHz`).
* **One-Click `Copy Spec` & Persistent Preferences:** Copy a formatted single-line forensic report (`Title | Codec Bitrate (Bit-Depth / Sample Rate) | Enc | Cutoff | EBU R128 | TP | DR | Phase | FFT`) to clipboard, with all UI preferences (`fftSize`, palette, dB floor, `LIN`/`LOG`, `Audible tabs only`) automatically persisted via `chrome.storage.local`.

### Web Worker Accelerated Drag & Drop & Offline Full-Track Hi-Res Scanner

* **Direct Drag & Drop (Popup & Dashboard):** Drag and drop local audio files (`FLAC`, `WAV`, `Opus`, `WebM`, `MP3`, `M4A`, `ALAC`, `AAC`, `OGG`, `AIFF`) directly onto the **Popup** or **Dashboard** (supports dropping multiple files at once or using **`+ Open File`** on the Dashboard) — no intermediate browser tab or `file://` permission required.
* **Non-Blocking Web Worker DSP (`dsp_worker.js`):** Transfers decoded `Float32Array` channels zero-copy to a dedicated background worker for 4x True Peak, Zero-Pad bit-depth checks, K-weighted EBU R128, and 540-column Radix-2 FFT with live progress updates (`0%` to `100%`).
* **Low-RAM Re-Scanning:** Retains lightweight `File` references instead of holding raw `ArrayBuffer` payloads in memory, re-reading only when switching FFT resolution (`512`–`16384`).
* **Bypasses Browser 48 kHz Live Ceiling:** Decodes local files via `OfflineAudioContext` at their **native header sample rate** (e.g., `96.0 kHz` with `48 kHz` Nyquist ceiling, `192.0 kHz` with `96 kHz` Nyquist), rendering a crisp `540 x 204` full-track spectrogram (`0:00` to end) in ~0.5–1.5 seconds.

### Popup & Multi-Tab Dashboard

* **Popup (`popup.html`):** Monitors the active tab via raw uncolored `chrome.tabCapture` and an Offscreen Document, restores calibrated waterfall history on reopen, and offers `Scan Full`, `Copy`, and direct drag-and-drop analysis.
* **Multi-Tab Dashboard (`dashboard.html`):** Tracks all audible and measured tabs in real time with native bit-depth/sample-rate (and zero-pad warning) badges, and supports running multiple concurrent Live FFT Probes, Popup mirrors, and Offline `FULL SCAN` / `LOCAL FILE` analyzers side-by-side.

## Changelog

### v1.0.3
* **Live vs. Full-Scan Cutoff Synchronization:** Tightened brickwall cliff detection to a narrow `450 Hz` transition window ($\ge 24\text{ dB}$ narrow drop, $\ge 22\text{ dB}$ immediate drop) and aligned standard 44.1/48 kHz roll-off tracking to `-99.5 dB` so smooth 48 kHz lossless live captures track peak edges closely (`~23.4–23.8 kHz`) while keeping lossy brickwall codecs locked accurately (`Opus ~20.1 kHz`).
* **Raw Tab-Capture Audio Constraints:** Disabled WebRTC APM audio processing flags (`googEchoCancellation`, `googAutoGainControl`, `googNoiseSuppression`, `googHighpassFilter`, `googTypingNoiseDetection`) on `offscreen.js` tab capture with safe fallback.

### v1.0.2
* **Lossless Peak-Edge Cutoff Alignment:** Aligned 44.1/48 kHz cutoff threshold (`-98 dB` cap, 90th-percentile band sampling) and excluded the final `1.1 kHz` anti-aliasing zone before Nyquist from brickwall cliff clamping.

### v1.0.1
* **Extensible Binary Magic-Bytes Parser (7 Formats):** Added native binary header & tag parsing for `Ogg` (`OpusHead`/`OpusTags`, `Vorbis`, `Ogg FLAC`), `WebM`/`Matroska` (EBML `CodecID` + `WritingApp`), `MP4`/`M4A` (`ALAC`, `FLAC`, `Opus`, `AAC`, `AC-3`/`E-AC-3` + `ilst` tags), `MP3` (`ID3v2.3/2.4` + MPEG frame sync + `LAME`/`Lavf`), `AIFF`/`AIFC`, and `WAV LIST/INFO`.
* **Fixed Codec Misdetection:** Restricted URL codec fallback to HTTP MIME types and final filename extensions so parent folder names (e.g., `/FLAC/`) never override the real codec; prioritized verified binary headers across `background.js`, `popup.js`, and `dashboard.js`.
* **Hi-Res Bin-Width Compensation & Brickwall Refinement:** Compensated Hi-Res cutoff noise floors for FFT bin width ($\Delta f = f_s / N$) so `96 kHz` masters stay consistent across `512`–`16384` FFT sizes.

### v1.0.0
* **Web Worker Offline DSP (`dsp_worker.js`):** Moved CPU-heavy offline Full-Track analysis to a dedicated background worker using zero-copy Transferable buffers with live progress reporting (`0%` to `100%`).
* **Memory Optimization:** Replaced cached `ArrayBuffer` retention with lightweight `File` references for dropped local tracks.
* **Persistent User Preferences:** Automatically saves and restores FFT size, color palette, dB noise floor, `LIN`/`LOG` scale, and `Audible tabs only` in `chrome.storage.local`.
* **Mono-Safe Live Stereo Metering:** Inserted an explicit 2-channel upmix bus prior to stereo splitting and K-weighting in `offscreen.js` and `dashboard.js`.
* **FLAC `VORBIS_COMMENT` Tags & One-Click `Copy Spec`:** Added FLAC metadata/encoder extraction and clipboard spec summary export across Popup and Dashboard; consolidated shared DSP logic in `audio_analyzer.js`.

### v0.9.0
* **Zero-Pad Bit-Depth Verification:** Added exact WAV PCM trailing-zero inspection and native-rate $2^{23}$ quantization-grid inspection for 24-bit FLAC (`24/24-bit` vs. `16→24 PAD`).
* **Full EBU R128 Broadcast Suite:** Added 4-cell EBU R128 strip (`I`, `S`/`MaxS`, `LRA`, `PLR`) alongside `M`/`MaxM`, `TP` (`dBTP`), and `DR` in both Popup and Dashboard.
* **Direct Drag & Drop + Time-Calibrated Waterfall:** Added drag-and-drop and `+ Open File` support, synchronized `30 cols/sec` waterfall history (`540` cols = `18.0s` offscreen ring buffer), and upgraded Full-Scan resolution to `540 x 204`.

### v0.8.0 – v0.8.4
* **Forensic & Mastering Foundation:** Added pure JS `FLAC`/`WAV` header parsing, Offline Full-Track Hi-Res scanning (`Scan Full`), ITU-R BS.1770-4 LUFS + 4x True Peak, Stereo `L / R` + Phase Correlation ($\Phi$), selectable FFT window sizes (`512`–`16384`) with seamless live switching (`resetSeq` + `resampleMaxHold`), and foobar2000-style spectrogram contrast tuning.

## Installation (Load Unpacked)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/mercury1902/audio_extension_web.git
   ```
2. **Open Chrome Extensions:**
   Navigate to `chrome://extensions` in Google Chrome (or any Chromium-based browser).
3. **Enable Developer Mode:**
   Toggle **Developer mode** ON in the top-right corner of the page.
4. **Load the Extension:**
   Click **Load unpacked** and select the cloned `audio_extension_web` directory (the folder containing `manifest.json`).
5. **Enable Local File Access (Optional — for `file://` browser tabs):**
   * On the **Audio Bitrate Probe** card in `chrome://extensions`, click **Details**.
   * Scroll down and enable **Allow access to file URLs**.
   * *(Note: Direct Drag & Drop and `+ Open File` inside the Popup/Dashboard work immediately without this setting.)*
6. **Reload Media Tabs:**
   Press `F5` on any already-open audio or video tabs so the telemetry hooks attach before playback initializes.

## Usage

* **Streaming Web Audio (YouTube Music, YouTube, SoundCloud, etc.):** Open the tab, play audio, and click the extension icon to view Layer 1 bitrate metrics. Click **Start FFT** to inspect the live spectrum, EBU R128 loudness (`I`, `S`, `LRA`, `PLR`), stereo phase, and waterfall spectrogram.
* **Instant Local File Inspection (Drag & Drop):** Drag any `FLAC`, `WAV`, `Opus`, `WebM`, `MP3`, `M4A`, `ALAC`, `OGG`, or `AIFF` file directly onto the **Dashboard** (or click **`+ Open File`**) for an immediate non-blocking Web Worker Hi-Res Full-Track Spectrogram, Zero-Pad Bit-Depth check, binary codec/encoder readout, and complete EBU R128 report.
* **Local `file://` Audio Tabs:** Open a local file directly in a Chrome tab (with *Allow access to file URLs* enabled) to monitor native header metadata (`Bit Depth / Sample Rate`) and trigger **Scan Full** or live **Start FFT**.
* **Adjusting FFT Resolution & Copying Reports:** Use the FFT dropdown (`512`–`16384`) on the Spectrogram toolbar to trade between sharp transient timing (`512`–`1024`) and ultra-fine frequency resolution (`8192`–`16384`). Click **Copy** / **Copy Spec** on any active analyzer to copy the full measurement line to your clipboard.
* **Multi-Tab Monitoring:** Click **Dashboard ↗** in the popup toolbar to open the full-screen monitor. Click **+ Add FFT Probe** (or **Probe FFT** / **Scan Full** on any tab card). For live tab capture in the Dashboard, select the target tab under **Chrome Tab** and keep **Share tab audio** enabled.

## Project Structure

```text
audio_extension_web/
├── manifest.json         # Manifest V3 configuration (v1.0.3) and permissions
├── inject_main.js        # MAIN-world MSE hook and HTMLMediaElement scanner
├── content_bridge.js     # Isolated-world message relay to background worker
├── background.js         # Service worker: session state, HTTP/HLS headers, 7-format binary header parser, offscreen lifecycle
├── audio_analyzer.js     # Shared DSP & forensic engine: 7-format magic-bytes parser, Zero-Pad bit-depth checker, EBU R128 tracker, cutoff detector, preferences & Web Worker dispatcher
├── dsp_worker.js         # Dedicated background Web Worker for zero-lag offline Radix-2 FFT & EBU R128 processing
├── offscreen.html        # Hidden document host loading audio_analyzer.js and offscreen.js
├── offscreen.js          # Raw tabCapture DSP: live FFT (512–16384), ISO 31-band RTA, Mono-safe Stereo Phase, EBU R128 & calibrated 30 cols/sec waterfall ring buffer
├── bitrate_chart.js      # Smooth 12-segment bitrate Canvas renderer
├── popup.html            # Popup UI (Win32 / foobar2000 dark theme, EBU R128 strip, Copy Spec & Drag-and-Drop overlay)
├── popup.js              # Popup controller, Stereo/Phase/EBU meter, Spectrum, Spek Waterfall & persistent prefs
├── dashboard.html        # Multi-tab Dashboard UI (+ Open File, EBU R128 strip & Drag-and-Drop overlay)
└── dashboard.js          # Multi-tab grid manager and concurrent Live / Full-Scan / Local-File SpectralProbe engine
```

## Known Browser Limitations

* **DRM-Protected Content:** Services using Encrypted Media Extensions / Widevine (e.g., Spotify Web, Netflix) output silence to browser audio capture APIs. Layer 1 MSE bitrate telemetry still functions normally on supported streams.
* **Live Capture Sample Rate Ceiling:** Real-time `tabCapture` / `AudioContext` monitoring operates at the OS Shared Mode sample rate (typically `48 kHz`, yielding a `24 kHz` Nyquist ceiling). For local Hi-Res files (`96 kHz` / `192 kHz`), use **Drag & Drop**, **`+ Open File`**, or **Scan Full** to decode and analyze the audio at its native sample rate.