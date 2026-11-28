# Audio Bitrate Probe

A Manifest V3 Chrome extension for real-time audio bitrate telemetry, **EBU R128 / ITU-R BS.1770-4** broadcast loudness metering, stereo phase analysis, **Zero-Pad Bit-Depth** forensics, and high-resolution spectral verification (**FFT + Waterfall**) — styled after native Win32 / foobar2000 dark interfaces.

## Features

### Layer 1: Stream Telemetry, Native Header Parsing & Bit-Depth Forensics

* **Media Source Extensions (MSE) Hook:** Intercepts `MediaSource.prototype.addSourceBuffer` and `appendBuffer` in the `MAIN` world to measure compressed audio chunk sizes and durations prior to browser decoding, filtering out seek and micro-buffer spikes.
* **Direct, HLS & Local File Support:** Detects non-MSE `<audio>` / `<video>` elements, detached `new Audio()` instances, HTTP headers (`Content-Length`, `Content-Range`, `icy-br`), HLS (`.m3u8`) manifests, and local `file://` audio files.
* **Pure JS Native Header Parser (`FLAC` & `WAV`):** Reads raw binary headers (`STREAMINFO` for FLAC, `fmt ` chunk for WAV) to extract true **Bit Depth** (`16-bit`, `24-bit`), **Native Sample Rate** (`44.1` / `48` / `96` / `192 kHz`), channel count, and original **MD5** audio signature.
* **Zero-Pad Bit-Depth Verification:**
  * **WAV:** Inspects raw integer PCM samples directly from the `data` chunk via bitwise OR / trailing-zero analysis to measure true **Effective Bit Depth**.
  * **FLAC (24-bit):** Verifies integer quantization grid alignment ($2^{23}$) on native-rate decoded samples to flag 16-bit audio zero-padded into a 24-bit container.
  * **Visual Badges:** Displays verified true bit depth (e.g., `24/24-bit`) in green or highlights zero-padded upscales (e.g., `16→24 PAD`) with an alert badge and verdict warning.
* **Live Bitrate Metrics & 12-Segment History Chart:** Displays codec (`FLAC`, `WAV`, `AAC-LC`, `HE-AAC`, `Opus`, `Vorbis`, `MP3`, `HLS`), Rolling Average, Instant chunk bitrate, Peak bitrate, MIME type, toolbar badge indicators, and a smooth Canvas bar chart with hover inspection and automatic track-change resets via `navigator.mediaSession`.

### Layer 2: Real-Time Spectral, Stereo & EBU R128 Broadcast Loudness Analysis

* **Selectable FFT Window Size (`512` – `16384` pts):** Switch seamlessly between `512`, `1024`, `2048`, `4096` (default), `8192`, and `16384` points during live playback without clearing the running spectrogram, sample timer, or loudness accumulators — automatically resampling the Max-Hold envelope with narrow-bin gain compensation.
* **Linear & 31-Band Logarithmic Modes (`LIN` / `LOG`):** Toggle between a linear frequency axis (`0 kHz` to Nyquist) for pinpointing high-frequency cutoffs and a standard ISO 31-band 1/3-octave RTA (`20 Hz` to `20 kHz`).
* **Stereo `L / R` & Phase Correlation Meter:** Uses `ChannelSplitterNode(2)` to render independent Left/Right Peak & RMS bars alongside a real-time stereo Phase Correlation meter ($\Phi$ from `-1.0` to `+1.0`).
* **Full EBU R128 / ITU-R BS.1770-4 Loudness Suite (Popup & Dashboard):**
  * Dual-stage K-weighting filter chain tracking **Integrated (`I`)**, **Short-Term 3s / Max Short-Term (`S` / `MaxS`)**, and **Momentary 400ms / Max Momentary (`M` / `MaxM`)** loudness in **LUFS**.
  * **Loudness Range (`LRA` in `LU`):** Calculated per EBU Tech 3342 using dual-gated 3-second blocks (`-70 LUFS` absolute / `-20 LU` relative, 10th to 95th percentile).
  * **Peak-to-Loudness Ratio (`PLR` in `dB`):** Real-time and full-track dynamic headroom metric ($\text{Max True Peak} - \text{Integrated LUFS}$).
  * **4x Oversampled True Peak (`dBTP`) & Crest Factor (`DR`):** Catmull-Rom cubic interpolation inter-sample peak detector with clipping alerts.
* **Time-Calibrated Waterfall Spectrogram (Spek / foobar2000-Style):**
  * Synchronized `30 cols/sec` timeline across the Offscreen ring buffer (`540` cols = `18.0s`), Popup (`420` cols = `14.0s`), and Dashboard (`540` cols = `18.0s`) so reopening the Popup or Dashboard hydrates the full window with zero blank gaps or timestamp drift.
  * High-contrast perceptual gamma curve ($\gamma = 0.72$), `-24 dB` ceiling, 1px vertical harmonic body thickening, 5 selectable color palettes (`Inferno`, `Foobar`, `Spek`, `Viridis`, `Mono`), adjustable dynamic noise floors (`-90 dB`, `-105 dB`, `-120 dB`), and an interactive crosshair HUD.
* **Cross-Layer Cutoff & Authenticity Verification:** Combines adaptive near-Nyquist ultrasonic noise-floor estimation (10th percentile capped at `-98 dB`) with Layer 1 codec/bitrate and bit-depth checks to verify genuine Lossless / Hi-Res masters and flag suspected upscales.

### Direct Drag & Drop & Offline Full-Track Hi-Res Scanner

* **Direct Drag & Drop (Popup & Dashboard):** Drag and drop local audio files (`FLAC`, `WAV`, `MP3`, `M4A`, `AAC`, `OGG`, `Opus`) directly onto the **Popup** or **Dashboard** (supports dropping multiple files at once or using the **`+ Open File`** button on the Dashboard) — no intermediate browser tab or `file://` permission required.
* **Bypasses Browser 48 kHz Live Ceiling:** Decodes local files via `OfflineAudioContext` at their **native header sample rate** (e.g., `96.0 kHz` → `48 kHz` Nyquist ceiling, `192.0 kHz` → `96 kHz` Nyquist), exposing true ultrasonic content above `24 kHz`.
* **High-Resolution Full-Track Spectrogram (`540 × 204`):** Runs a custom cached Radix-2 FFT engine across the entire track to render a crisp 1:1 full-duration spectrogram (`0:00 → End`), exact track-wide EBU R128 metrics (`I`, `MaxS`, `MaxM`, `LRA`, `PLR`, `dBTP`), Zero-Pad Bit-Depth status, and Cutoff in ~0.5–2.0 seconds.
* **Instant FFT Re-Scan:** Dropped files keep their `ArrayBuffer` cached per probe card, so switching FFT size (`512`–`16384`) immediately re-renders the full track at the new resolution.

### Popup & Multi-Tab Dashboard

* **Popup (`popup.html`):** Monitors the active tab via `chrome.tabCapture` and an Offscreen Document, restores calibrated waterfall history on reopen, and accepts direct drag-and-drop files or one-click `Scan Full` for local `file://` tabs.
* **Multi-Tab Dashboard (`dashboard.html`):** Tracks all audible and measured tabs in real time with native bit-depth/sample-rate (and zero-pad warning) badges, and supports running multiple concurrent Live FFT Probes, Popup mirrors, and Offline `FULL SCAN` / `LOCAL FILE` analyzers side-by-side.

## Changelog

### v0.9.0

* **Zero-Pad Bit-Depth Verification:** Added exact integer PCM trailing-zero inspection for `WAV` (`data` chunk) and native-rate $2^{23}$ quantization-grid inspection for 24-bit `FLAC` files, displaying verified bit depth (`24/24-bit`) or flagging padded files (`16→24 PAD`).
* **Full EBU R128 Broadcast Suite:** Added a 4-cell EBU R128 readout strip (`I`, `S`/`MaxS`, `LRA`, `PLR`) alongside `M`/`MaxM`, `TP` (`dBTP`), and `DR` in both Popup and Dashboard for both live capture and offline scans.
* **Direct Drag & Drop + Local File Picker:** Enabled dragging and dropping audio files directly onto Popup and Dashboard (including multi-file drops and a `+ Open File` toolbar button on Dashboard) with instant FFT re-scanning.
* **Time-Calibrated Waterfall History & `540 × 204` Full-Scan Grid:** Standardized live waterfall cadence to `30 cols/sec` with a 540-column (`18.0s`) offscreen ring buffer so Popup (`14.0s`) and Dashboard (`18.0s`) hydrate seamlessly without left-edge gaps or time-axis drift, and upgraded Full-Scan output resolution to `540 × 204`.
* **Shared DSP Engine (`audio_analyzer.js`):** Consolidated header parsing, Zero-Pad bit-depth checks, EBU R128 tracking, cutoff detection, and offline Radix-2 FFT scanning into a shared module loaded by `offscreen.html`, `popup.html`, and `dashboard.html`.

### v0.8.4

* **Seamless Live FFT Switching:** Decoupled explicit resets from FFT window changes via `resetSeq` and added `resampleMaxHold()` with narrow-bin gain compensation so changing FFT size (`512`–`16384`) mid-playback preserves waterfall history, sample time, and loudness metrics.

### v0.8.2 – v0.8.3

* **Selectable FFT Sizes:** Added a 6-step FFT resolution selector (`512`, `1024`, `2048`, `4096` default, `8192`, `16384`) in both Popup and Dashboard, backed by dynamic Radix-2 lookup tables for offline Full Scans.
* **Stability Fix (v0.8.3):** Guarded animation buffer re-initialization when switching FFT sizes live to prevent render loop freezes.

### v0.8.1

* **High-Bandwidth Cutoff Refinement:** Updated ultrasonic noise-floor detection to use the lowest 10% of near-Nyquist bins (capped at `-98 dB`) with a finer `150 Hz` scan step at 48 kHz, preventing full-bandwidth `48 kHz` and Hi-Res `96 kHz` masters from prematurely pinning the cutoff line.

### v0.8.0

* **Forensic & Mastering Foundation:** Added pure JS `FLAC`/`WAV` header parsing, Offline Full-Track Hi-Res scanning (`Scan Full`), ITU-R BS.1770-4 K-weighted LUFS + 4x True Peak, independent Stereo `L / R` + Phase Correlation ($\Phi$), and foobar2000-style spectrogram contrast tuning.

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
* **Instant Local File Inspection (Drag & Drop):** Drag any `FLAC`, `WAV`, `MP3`, `M4A`, or `OGG` file directly onto the **Popup** or **Dashboard** (or click **`+ Open File`** in the Dashboard) for an immediate Hi-Res Full-Track Spectrogram, Zero-Pad Bit-Depth check, and complete EBU R128 report.
* **Local `file://` Audio Tabs:** Open a local file directly in a Chrome tab (with *Allow access to file URLs* enabled) to monitor native header metadata (`Bit Depth / Sample Rate`) and trigger **Scan Full** or live **Start FFT**.
* **Adjusting FFT Resolution:** Use the FFT dropdown (`512`–`16384`) on the Spectrogram toolbar to trade between sharp transient timing (`512`–`1024`) and ultra-fine frequency resolution (`8192`–`16384`). For Hi-Res `96 kHz` / `192 kHz` tracks, `8192` or `16384` provides the sharpest ultrasonic cutoff reading.
* **Multi-Tab Monitoring:** Click **Dashboard ↗** in the popup toolbar to open the full-screen monitor. Click **+ Add FFT Probe** (or **Probe FFT** / **Scan Full** on any tab card). For live tab capture in the Dashboard, select the target tab under **Chrome Tab** and keep **Share tab audio** enabled.

## Project Structure

```text
audio_extension_web/
├── manifest.json         # Manifest V3 configuration and permissions
├── inject_main.js        # MAIN-world MSE hook and HTMLMediaElement scanner
├── content_bridge.js     # Isolated-world message relay to background worker
├── background.js         # Service worker: session state, HTTP/HLS headers, FLAC/WAV header & WAV PCM byte parser, offscreen lifecycle
├── audio_analyzer.js     # Shared DSP engine: header parser, Zero-Pad bit-depth checker, EBU R128 tracker (I/S/M/LRA/PLR), 4x True Peak & Offline Radix-2 Full Scanner
├── offscreen.html        # Hidden document host loading audio_analyzer.js and offscreen.js
├── offscreen.js          # Live FFT (512–16384), ISO 31-band RTA, Stereo Phase, EBU R128 & calibrated 30 cols/sec waterfall ring buffer
├── bitrate_chart.js      # Smooth 12-segment bitrate Canvas renderer
├── popup.html            # Popup UI (Win32 / foobar2000 dark theme, EBU R128 strip & Drag-and-Drop overlay)
├── popup.js              # Popup controller, Stereo/Phase/EBU meter, Spectrum, Spek Waterfall & Drag-and-Drop handler
├── dashboard.html        # Multi-tab Dashboard UI (+ Open File, EBU R128 strip & Drag-and-Drop overlay)
└── dashboard.js          # Multi-tab grid manager and concurrent Live / Full-Scan / Local-File SpectralProbe engine
```

## Known Browser Limitations

* **DRM-Protected Content:** Services using Encrypted Media Extensions / Widevine (e.g., Spotify Web, Netflix) output silence to browser audio capture APIs. Layer 1 MSE bitrate telemetry still functions normally on supported streams.
* **Live Capture Sample Rate Ceiling:** Real-time `tabCapture` / `AudioContext` monitoring operates at the OS Shared Mode sample rate (typically `48 kHz`, yielding a `24 kHz` Nyquist ceiling). For local Hi-Res files (`96 kHz` / `192 kHz`), use **Drag & Drop**, **`+ Open File`**, or **Scan Full** to decode and analyze the audio at its native sample rate.