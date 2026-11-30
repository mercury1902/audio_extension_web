# Audio Bitrate Probe

A Manifest V3 Chrome extension for real-time audio bitrate telemetry, **EBU R128 / ITU-R BS.1770-4** broadcast loudness metering, **DR14** dynamic range measurement, stereo phase analysis, **Zero-Pad Bit-Depth** forensics, binary container inspection, true **Stereo L/R + Mid/Side** spectral verification (**FFT + Waterfall**), and **Compare A/B** overlay analysis — styled after native Win32 / foobar2000 dark interfaces.

## Features

### Layer 1: Stream Telemetry, Unified Binary Magic-Bytes Parser & Bit-Depth Forensics

* **Media Source Extensions (MSE) Hook:** Intercepts `MediaSource.prototype.addSourceBuffer` and `appendBuffer` in the `MAIN` world to measure compressed audio chunk sizes and durations prior to browser decoding, filtering out seek and micro-buffer spikes.

* **Direct, HLS & Local File Support:** Detects non-MSE `<audio>` / `<video>` elements, detached `new Audio()` instances, HTTP headers (`Content-Length`, `Content-Range`, `icy-br`), HLS (`.m3u8`) manifests, and local `file://` audio files.

* **Single-Source Pure JS Magic-Bytes & Container Parser (7 Format Families):** Shared directly between `background.js` (via `importScripts("audio_analyzer.js")`), the Offscreen document, Popup, Dashboard, and Web Worker:

  * **FLAC (`fLaC`):** Reads `STREAMINFO` (bit depth, sample rate, channels, total samples, original MD5) and `VORBIS_COMMENT` (Title, Artist, Album, Encoder/Vendor string).

  * **WAV / RIFF (`RIFF....WAVE`):** Parses `fmt ` (PCM / IEEE Float / Extensible), `LIST/INFO` tags (`INAM`, `IART`, `IPRD`, `ISFT`), and performs raw PCM `data` chunk bit-depth inspection.

  * **Ogg (`OggS`):** Distinguishes **Opus** (`OpusHead` + `OpusTags`), **Vorbis** (`\x01vorbis` + `\x03vorbis`), and **Ogg FLAC** (`\x7fFLAC`).

  * **WebM / Matroska (EBML `0x1A45DFA3`):** Extracts authoritative `CodecID` (`A_OPUS`, `A_VORBIS`, `A_FLAC`, `A_ALAC`, `A_AAC`, `A_MPEG/L3`, `A_AC3`, `A_EAC3`, `A_PCM`) alongside `WritingApp` / `MuxingApp`.

  * **MP4 / M4A / MOV (`ftyp`):** Inspects `stsd` sample entries (`alac` with bit depth & sample rate, `dfLa` FLAC, `Opus`, `mp4a` AAC, `ac-3`/`ec-3`) and iTunes `ilst` metadata (`©nam`, `©ART`, `©alb`, `©too`).

  * **MP3 (`ID3` v2.3/v2.4 & MPEG Sync `0xFFE0`):** Parses ID3 text frames (`TIT2`, `TPE1`, `TALB`, `TSSE`), MPEG frame headers, and `LAME` / `Lavf` encoder signatures.

  * **AIFF / AIFC (`FORM....AIFF`):** Decodes `COMM` channels, bit depth, total samples, and 80-bit IEEE extended sample rate.

  * **Verified Codec Priority:** Authoritative binary magic bytes override URL/extension guesses, and URL fallback inspects only MIME types and final file extensions (immune to parent directory names such as `/FLAC/`).

* **Zero-Pad Bit-Depth Verification:**

  * **WAV:** Performs bitwise OR trailing-zero analysis directly on raw integer PCM samples in the `data` chunk to compute exact **Effective Bit Depth**.

  * **FLAC (24-bit):** Verifies integer quantization grid alignment ($2^{23}$) on native-rate decoded samples to detect 16-bit audio zero-padded into a 24-bit container.

  * **Visual Badges:** Displays verified true bit depth (e.g., `24/24-bit`) in green or highlights zero-padded upscales (e.g., `16->24 PAD`) with an alert badge and verdict warning.

* **Live Bitrate Metrics & 12-Segment History Chart:** Displays codec (`FLAC`, `ALAC`, `WAV`, `AIFF`, `AAC-LC`, `HE-AAC`, `Opus`, `Vorbis`, `MP3`, `HLS`), Rolling Average, Instant chunk bitrate, Peak bitrate, MIME type, Encoder info, toolbar badge indicators, and a smooth Canvas bar chart with hover inspection and automatic track-change resets via `navigator.mediaSession`.

### Layer 2: Stereo L/R + Mid/Side Spectral, DR14 & EBU R128 Analysis

* **Stereo L/R & Mid/Side Channel Matrix (`L/R` | `MID` | `SIDE`):**

  * **`L/R` (Independent Stereo Max):** Runs separate FFT analyzers on Left and Right channels and merges per-bin peak power ($\max(|X_L(f)|^2, |X_R(f)|^2)$), preventing high-frequency phase cancellation on wide stereo mixes, anti-phase hi-hats, reverb tails, and Haas synths.

  * **`MID` ($0.5 \cdot (L + R)$) & `SIDE` ($0.5 \cdot (L - R)$):** Instantaneously isolates center-panned energy (`MID`) and stereo difference information (`SIDE`) on both the Spectrum and Waterfall Spectrogram — ideal for exposing **Joint Stereo / Intensity Stereo** high-frequency collapsing (e.g., MP3/AAC tracks dropping to mono above `14–16 kHz` while `L/R` still shows energy up to `20 kHz`). Pure mono tracks cleanly report `No Side` when `SIDE` is selected.

  * **Zero-Latency Switching:** Offline Full Scan derives complex `MID` and `SIDE` spectra mathematically from the L/R FFTs in a single pass, while Live Capture runs parallel matrix `GainNode` analyzers (`fftAnalyserM` / `fftAnalyserS`) and background `18.0s` waterfall ring buffers for all three modes simultaneously.

* **Selectable FFT Window (`512`–`16384` pts) & Scale (`LIN` / `LOG`):**

  * Switch seamlessly between `512`, `1024`, `2048`, `4096` (default), `8192`, and `16384` points during live playback without clearing the running spectrogram, sample timer, or loudness/DR14 accumulators — automatically resampling both `maxHold` and `avgSpec` with narrow-bin gain compensation.

  * Toggle between a linear frequency axis (`0 kHz` to Nyquist) for pinpointing high-frequency cutoffs and a standard ISO 31-band 1/3-octave RTA (`20 Hz` to `20 kHz`).

* **Stereo `L / R` & Phase Correlation Meter (Mono-Safe):** Routes audio through an explicit 2-channel upmix bus before `ChannelSplitterNode(2)` so Mono streams populate both Left and Right bars evenly ($\Phi = +1.00$), alongside real-time Stereo Phase Correlation ($\Phi \in [-1.0, +1.0]$).

* **Broadcast-Accurate EBU R128 / ITU-R BS.1770-4 Loudness & DR14 Suite (Popup & Dashboard):**

  * **EBU R128 Loudness:** Uses an exact bilinear-transformed **`IIRFilterNode`** K-weighting chain shared with offline Full Scan (synchronized to exact `25 ms` / `50 ms` ticks with automatic time-buffer scaling up to `4096` / `8192` samples at Hi-Res `96 kHz` rates) so live **Integrated (`I`)**, **Short-Term (`S` / `MaxS`)**, and **Momentary (`M` / `MaxM`)** readings stay within $\pm 0.1\text{ LUFS}$ of full-track offline scans.

  * **Loudness Range (`LRA` in `LU`):** Calculated per EBU Tech 3342 using dual-gated 3-second blocks (`-70 LUFS` absolute / `-20 LU` relative, 10th to 95th percentile).

  * **Peak-to-Loudness Ratio (`PLR` in `dB`):** Real-time and full-track dynamic headroom metric ($\text{PLR} = \text{Max True Peak} - \text{Integrated LUFS}$).

  * **Authentic DR14 (`DR` — TT Dynamic Range / foobar2000 `foo_dr` Standard):** Evaluates non-overlapping 3-second blocks per channel ($\text{RMS}_{\text{TT}} = \sqrt{\frac{2}{N}\sum x^2}$), comparing the 2nd highest block peak against the RMS of the top 20% loudest blocks averaged across L/R — aligned within $\pm 0.1\text{ dB}$ between Live Capture (`Dr14Tracker`) and Offline Full Scan (`computeDr14Offline`).

  * **4x Oversampled True Peak (`dBTP`):** Catmull-Rom cubic interpolation inter-sample peak detector with clipping alerts.

* **260Hz-Optimized Time-Calibrated Waterfall Spectrogram (Spek / foobar2000-Style):**

  * Circular ring-buffer canvas indexing (`wfWriteCol`) eliminates per-column GPU self-copies and `Float32Array.copyWithin` memory shifts, paired with `{ alpha: false }` opaque 2D contexts, `ResizeObserver` dimension caching, cached gradients, and idle IPC gating (`abp_ui_stream`) when Popup/Dashboard are closed.

  * Synchronized `30 cols/sec` timeline across the Offscreen ring buffer (`540` cols = `18.0s`), Popup (`420` cols = `14.0s`), and Dashboard (`540` cols = `18.0s`) for seamless history hydration across `L/R`, `MID`, and `SIDE`.

  * High-contrast perceptual gamma curve ($\gamma = 0.72$), `-24 dB` ceiling, 1px vertical harmonic body thickening, 5 selectable color palettes (`Inferno`, `Foobar`, `Spek`, `Viridis`, `Mono`), adjustable dynamic noise floors (`-90 dB`, `-105 dB`, `-120 dB`), and an interactive crosshair HUD.

* **Unified Blackman + Dual-Spectrum Cutoff Verification:**

  * Uses identical **Blackman** ($\alpha = 0.16$) FFT windowing in both Live Capture and Offline Full Scan, cross-checking `maxHold` against accumulated `avgSpec` to reject intermittent clipping shelves on hot masters while preserving full bandwidth on clean `44.1` / `48 kHz` tracks.

  * Caps brickwall pre-cliff shoulders against a `1.5 kHz` wide median baseline so narrow resonance spikes cannot trigger false cutoffs, and inspects pre-rolloff ultrasonic shelves (`38–43.8 kHz`) on Hi-Res `96 kHz`+ streams to keep Live and Full-Scan Hi-Res cutoffs tightly aligned.

* **One-Click `Copy Spec` & Persistent Preferences:** Copy a formatted single-line forensic report (`Title | Codec Bitrate (Bit-Depth / Sample Rate) | Enc | Cutoff | EBU R128 | TP | DR | Phase | FFT`) to clipboard, with all UI preferences (`fftSize`, `channelMode`, palette, dB floor, `LIN`/`LOG`, `Audible tabs only`) automatically persisted via `chrome.storage.local`.

### Compare A/B Overlay Studio (Dashboard)

* **Hz-Aligned Dual-Track Spectrum Overlay:** Select any two active Live Probes, Popup mirrors, or Offline Full-Scan files (**Track A** in blue vs. **Track B** in amber) to overlay their `Max-Hold` curves and cutoff markers on a unified frequency axis — automatically aligning cross-rate comparisons (e.g., `96.0 kHz` Hi-Res vs. `44.1 kHz` CD master).

* **Interactive Crosshair Delta HUD:** Hover anywhere across the overlaid graph to inspect exact frequency (`kHz`/`Hz`), Track A level (`dB`), Track B level (`dB`), and real-time level difference ($\Delta(B - A)$ in `dB`).

* **Side-by-Side Metric Delta Table & `Copy A/B`:** Compares **Format / Bit-Depth / Sample Rate**, **Cutoff**, **DR14**, **Integrated LUFS**, **LRA / PLR**, **True Peak**, and **Stereo Phase ($\Phi$)** with color-coded $\Delta(B - A)$ readouts, synchronized **`L/R` | `MID` | `SIDE`** and **`LIN` | `LOG`** toggles, **`Swap A ↔ B`**, and one-click **`Copy A/B`** clipboard export.

### Web Worker Accelerated Drag & Drop & Unrestricted Offline Hi-Res Full-Track Scanner

* **Direct Drag & Drop (Popup & Dashboard):** Drag and drop local audio files (`FLAC`, `WAV`, `Opus`, `WebM`, `MP3`, `M4A`, `ALAC`, `AAC`, `OGG`, `AIFF`) directly onto the **Popup** or **Dashboard** (supports dropping multiple files at once or using **`+ Open File`** on the Dashboard) — no intermediate browser tab or `file://` permission required.

* **Non-Blocking Streaming-Memory Web Worker DSP (`dsp_worker.js`):** Transfers decoded `Float32Array` channels zero-copy to a dedicated background worker for 4x True Peak, DR14, Zero-Pad bit-depth checks, zero-allocation streaming K-weighted EBU R128 (cutting peak Worker RAM by $\sim 50\%$), linear RMS power spectrum bars, and 540-column Stereo L/R + Mid/Side Blackman Radix-2 FFT (with automatic $2\times$/$3\times$ transient oversampling at `512`–`2048-pt`) with live progress updates (`0%` to `100%`).

* **Low-RAM Re-Scanning:** Retains lightweight `File` references instead of holding raw `ArrayBuffer` payloads in memory, re-reading only when switching FFT resolution (`512`–`16384`).

* **Unrestricted Native Hi-Res Decoding (Up to `384 kHz`):** Decodes local files via `OfflineAudioContext` at their **exact native header sample rate** (e.g., `96.0 kHz`, `192.0 kHz`, up to `384.0 kHz` with zero file-size caps or forced downsampling) while avoiding redundant compressed buffer duplication prior to decoding.

## Changelog

### v1.2.0

* **Mid/Side Channel Matrix (`L/R` | `MID` | `SIDE`):** Added instant channel-mode switching across Popup, Dashboard Probes, and Offline Full Scan (`audio_analyzer.js`, `offscreen.js`, `dashboard.js`, `popup.js`, `background.js`), computing complex `MID` ($0.5(L+R)$) and `SIDE` ($0.5(L-R)$) spectra, cutoffs, and parallel `18.0s` waterfall ring buffers without losing accumulated history.

* **Compare A/B Overlay Studio:** Added the interactive **Compare A/B** panel on the Dashboard to overlay Hz-aligned spectra of any two probes/files (`LIN`/`LOG` and `L/R`/`MID`/`SIDE`), inspect live $\Delta(B - A)$ values under a crosshair HUD, compare `Cutoff`, `DR14`, `LUFS`, `LRA/PLR`, `TP`, and `Phase` deltas in a side-by-side table, swap A/B slots, and copy formatted A/B reports.

### v1.1.0

* **True Stereo L/R Independent FFT:** Replaced Mono downmix FFT with separate Left/Right channel FFT analysis merged via per-bin $\max(L, R)$ across `offscreen.js`, `dashboard.js`, and offline Full Scan (`audio_analyzer.js`), preserving anti-phase stereo high-frequency energy.

* **Authentic DR14 Dynamic Range (`TT Dynamic Range` / `foo_dr`):** Replaced Crest Factor estimation with standard 3-second block DR14 calculation (`computeDr14Offline` and live `Dr14Tracker`), unifying Live and Full-Scan `DR` metrics within $\pm 0.1\text{ dB}$.

* **Single-Source Binary Header Parser:** Refactored `background.js` to load `audio_analyzer.js` via `importScripts("audio_analyzer.js")`, eliminating over 800 lines of duplicated container parser code.

* **Streaming K-Weighting & Unrestricted Native Hi-Res Decode:** Converted offline K-Weighting to zero-allocation streaming biquads (cutting peak Web Worker RAM by $\sim 50\%$), removed duplicate compressed buffer copies during decode, and expanded unrestricted native-rate decoding up to `384 kHz` with no file-size or sample-rate downsampling limits.

### v1.0.7

* **Bit-Exact Live EBU R128 K-Weighting (`IIRFilterNode`):** Replaced live `BiquadFilterNode` chains in `offscreen.js` and `dashboard.js` with exact bilinear-transformed ITU-R BS.1770-4 `IIRFilterNode` filters (`createKWeightingNodes`), fixing Web Audio's dB-unit high-pass `Q` over-boost (`30–100 Hz`) so Live `I`/`LRA`/`PLR` readings align within $\pm 0.1\text{ LUFS}$ of Full Scan; automatically scales live time-domain buffers (`4096`/`8192`) for Hi-Res sample rates ($> 50\text{ kHz}$).

* **Hi-Res `96 kHz` Live vs. Full-Scan Cutoff Alignment:** Added flat ultrasonic noise-shelf detection (`38–43.8 kHz`) alongside near-Nyquist sampling so Windows/Chrome's `44–48 kHz` live anti-aliasing roll-off no longer pulls Hi-Res cutoffs above Full Scan.

* **Linear RMS Power Spectrum Bars for Full Scan:** Switched Full-Scan spectrum bars (`liveBins`/`logLiveBins`) from arithmetic dB averaging to linear RMS power averaging so quiet passages do not hide ultrasonic energy above `26 kHz`, while keeping dB-mean `avgSpec` for cutoff clipping-shelf detection.

### v1.0.6

* **Unified Blackman + Dual-Spectrum Cutoff Engine:** Unified offline Full-Scan windowing to Blackman ($\alpha = 0.16$) matching Chrome's `AnalyserNode`, cross-checked `maxHold` with accumulated `avgSpec` in both Live and Full Scan (removing `cutoffHold` and bass-penalty offsets), extended near-Nyquist noise-floor estimation to `44.1 kHz` tracks, added `1.5 kHz` wide-median shoulder clamping to reject narrow resonance spikes, and excluded Chrome's `22.2–24.0 kHz` live roll-off from `avgSpec` shelf clamping.

### v1.0.5

* **Bass Clipping & Short-FFT Cutoff Hardening:** Added heavy-bass clipping protection and short-FFT bin compensation for loud resampled masters (`44.1 -> 48 kHz`), later unified into the `avgSpec` + Blackman engine in `v1.0.6`.

### v1.0.4

* **260Hz Smoothness & Zero-Allocation Canvas Pipeline:** Converted live Waterfall rendering in `popup.js` and `dashboard.js` to circular ring-buffer indexing (`wfWriteCol`), enabled `{ alpha: false }` on all opaque 2D contexts, cached gradients and `ResizeObserver` canvas metrics outside `requestAnimationFrame`, and added `abp_ui_stream` port tracking to suppress offscreen IPC broadcasts when no UI is open.

* **Continuous Waveform Coverage & Multi-Slice Offline FFT:** Standardized `offscreen.js` to `25 ms` ticks and `dashboard.js` local probes to `50 ms` ticks with `4096`-sample buffers (exact divisors of `100 ms` / `400 ms` / `3000 ms` EBU windows), and added $2\times$/$3\times$ transient sub-slice oversampling for `512`–`2048-pt` offline Full Scans.

### v1.0.3

* **Live vs. Full-Scan Cutoff Synchronization:** Tightened brickwall cliff detection to a narrow `450 Hz` transition window ($\ge 24\text{ dB}$ narrow drop, $\ge 22\text{ dB}$ immediate drop) and disabled WebRTC APM audio processing flags (`googEchoCancellation`, `googAutoGainControl`, `googNoiseSuppression`, `googHighpassFilter`, `googTypingNoiseDetection`) on `offscreen.js` tab capture.

### v1.0.2

* **Lossless Peak-Edge Cutoff Alignment:** Aligned `44.1`/`48 kHz` cutoff peak-edge tracking with 90th-percentile band sampling and excluded the final `1.1 kHz` anti-aliasing zone before Nyquist from brickwall cliff clamping.

### v1.0.1

* **Extensible Binary Magic-Bytes Parser (7 Formats):** Added native binary header & tag parsing for `Ogg` (`OpusHead`/`OpusTags`, `Vorbis`, `Ogg FLAC`), `WebM`/`Matroska` (EBML `CodecID` + `WritingApp`), `MP4`/`M4A` (`ALAC`, `FLAC`, `Opus`, `AAC`, `AC-3`/`E-AC-3` + `ilst` tags), `MP3` (`ID3v2.3/2.4` + MPEG frame sync + `LAME`/`Lavf`), `AIFF`/`AIFC`, and `WAV LIST/INFO`.

* **Fixed Codec Misdetection & Hi-Res Bin-Width Compensation:** Restricted URL codec fallback to MIME types and final filename extensions, and compensated Hi-Res cutoff noise floors for FFT bin width ($\Delta f = f_s / N$).

### v1.0.0

* **Web Worker Offline DSP (`dsp_worker.js`):** Moved CPU-heavy offline Full-Track analysis to a dedicated background worker using zero-copy Transferable buffers with live progress reporting (`0%` to `100%`), switched dropped files to lightweight `File` references, added persistent preferences in `chrome.storage.local`, Mono-safe stereo upmixing, FLAC `VORBIS_COMMENT` tags, and one-click `Copy Spec`.

### v0.9.0

* **Zero-Pad Bit-Depth Verification & Full EBU R128 Suite:** Added WAV PCM trailing-zero and 24-bit FLAC $2^{23}$ quantization-grid checks (`24/24-bit` vs. `16->24 PAD`), 4-cell EBU R128 strip (`I`, `S`/`MaxS`, `LRA`, `PLR`), Direct Drag & Drop, `+ Open File`, and time-calibrated `30 cols/sec` waterfall history.

### v0.8.0 – v0.8.4

* **Forensic & Mastering Foundation:** Added pure JS `FLAC`/`WAV` header parsing, Offline Full-Track Hi-Res scanning (`Scan Full`), ITU-R BS.1770-4 LUFS + 4x True Peak, Stereo `L / R` + Phase Correlation ($\Phi$), selectable FFT window sizes (`512`–`16384`), and foobar2000-style spectrogram contrast tuning.

## Local Installation (Load Unpacked)

1. **Clone the repository:**

   ```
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

* **Streaming Web Audio (YouTube Music, YouTube, SoundCloud, etc.):** Open the tab, play audio, and click the extension icon to view Layer 1 bitrate metrics. Click **Start FFT** to inspect the live spectrum, EBU R128 loudness (`I`, `S`, `LRA`, `PLR`), DR14 dynamic range, stereo phase, and waterfall spectrogram.

* **Mid/Side Channel Forensics (`L/R` | `MID` | `SIDE`):** Use the **`L/R` | `MID` | `SIDE`** toggle above the spectrum chart to switch between stereo peak energy, center-channel `MID`, and stereo difference `SIDE` (useful for spotting Joint Stereo high-frequency cutoffs on lossy tracks).

* **Instant Local File Inspection (Drag & Drop):** Drag any `FLAC`, `WAV`, `Opus`, `WebM`, `MP3`, `M4A`, `ALAC`, `OGG`, or `AIFF` file directly onto the **Dashboard** (or click **`+ Open File`**) for an immediate non-blocking Web Worker Hi-Res Full-Track Spectrogram, Zero-Pad Bit-Depth check, binary codec/encoder readout, DR14 score, and complete EBU R128 report.

* **Compare A/B Two Masters or Streams:** With two or more probes/files open in the **Dashboard**, click **Compare A/B** on any card (or in the top toolbar) to overlay both spectra on a Hz-aligned axis, hover for $\Delta(B - A)$ dB differences, switch `L/R` / `MID` / `SIDE`, and copy the comparison table via **Copy A/B**.

* **Local `file://` Audio Tabs:** Open a local file directly in a Chrome tab (with *Allow access to file URLs* enabled) to monitor native header metadata (`Bit Depth / Sample Rate`) and trigger **Scan Full** or live **Start FFT**.

* **Adjusting FFT Resolution & Copying Reports:** Use the FFT dropdown (`512`–`16384`) on the Spectrogram toolbar to trade between sharp transient timing (`512`–`1024`) and ultra-fine frequency resolution (`8192`–`16384`). Click **Copy** / **Copy Spec** on any active analyzer to copy the full measurement line to your clipboard.

## Project Structure

```
audio_extension_web/
├── manifest.json         # Manifest V3 configuration (v1.2.0) and permissions
├── inject_main.js        # MAIN-world MSE hook and HTMLMediaElement scanner
├── content_bridge.js     # Isolated-world message relay to background worker
├── background.js         # Service worker: imports audio_analyzer.js for unified binary header parsing, session state, HTTP/HLS headers, UI port & offscreen lifecycle
├── audio_analyzer.js     # Shared DSP & forensic engine: 7-format magic-bytes parser, Zero-Pad bit-depth checker, streaming IIR K-Weighting & EBU R128, DR14 (TT Dynamic Range), unified Blackman Stereo L/R + Mid/Side FFT cutoff detector, linear RMS spectrum & Web Worker dispatcher
├── dsp_worker.js         # Dedicated background Web Worker for zero-lag offline Stereo L/R + Mid/Side Blackman Radix-2 FFT, DR14 & streaming EBU R128 processing
├── offscreen.html        # Hidden document host loading audio_analyzer.js and offscreen.js
├── offscreen.js          # Raw tabCapture DSP: live Stereo L/R + Mid/Side FFT (512–16384), ISO 31-band RTA, Mono-safe Stereo Phase, exact IIR EBU R128 + DR14, UI-aware IPC & parallel 30 cols/sec waterfall ring buffers
├── bitrate_chart.js      # Smooth 12-segment bitrate Canvas renderer
├── popup.html            # Popup UI (Win32 / foobar2000 dark theme, EBU R128 strip, Copy Spec & Drag-and-Drop overlay)
├── popup.js              # Popup controller, L/R + Mid/Side channel switcher, 260Hz ring-buffer Waterfall, zero-alpha Canvas pipeline, Stereo/Phase/EBU/DR14 meter & persistent prefs
├── dashboard.html        # Multi-tab Dashboard UI (+ Open File, EBU R128 strip & Drag-and-Drop overlay)
└── dashboard.js          # Multi-tab grid manager, concurrent Live Stereo L/R + Mid/Side / Full-Scan / Local-File SpectralProbe engine & Compare A/B Overlay Studio

```

## Known Browser Limitations

* **DRM-Protected Content:** Services using Encrypted Media Extensions / Widevine (e.g., Spotify Web, Netflix) output silence to browser audio capture APIs. Layer 1 MSE bitrate telemetry still functions normally on supported streams.

* **Live Capture Sample Rate Ceiling:** Real-time `tabCapture` / `AudioContext` monitoring operates at the OS Shared Mode sample rate (typically `48 kHz`, or `96 kHz` when Windows Shared Mode is configured to `96 kHz`). When playing `44.1 kHz` tracks at `48 kHz` Shared Mode, Chrome's resampler introduces minor anti-imaging transition roll-off; for bit-exact native inspection (`44.1` / `96` / `192` / `384 kHz`), use **Drag & Drop**, **`+ Open File`**, or **Scan Full**.