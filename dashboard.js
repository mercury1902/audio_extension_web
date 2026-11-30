const AA = globalThis.AudioAnalyzer;

let cachedTabs = [];
let userPrefs = { ...AA.DEFAULT_PREFS };
let onlyAudible = false;
let dragDepth = 0;

// Manage multiple concurrent FFT spectral probes (live local, remote popup, and offline full-scan)
const probes = new Map(); // probeId -> SpectralProbe
let sharedAudioCtx = null;
let nextProbeSeq = 1;
let pendingLinkTabId = null;

// Unified loops for all active probes
let rafId = null;
let lastRenderTs = 0;
let analysisTimer = null;

const DEFAULT_FFT_SIZE = AA.DEFAULT_FFT_SIZE;
const TIME_FFT_SIZE = 4096; // 85.3ms @ 48kHz — 100% continuous coverage with 50ms analysis tick
const ANALYSIS_MS = 50;     // Exact divisor of 100ms hop, 400ms Momentary & 3000ms Short-Term
const LOCAL_CUTOFF_EVERY_N_TICKS = 3; // 150ms cutoff & DOM refresh cadence
const DISPLAY_BINS = 112;

const MIN_DB = -105;
const MAX_DB = -15;
const ATTACK_SPEED = 36;
const DECAY_SPEED = 14;
const PEAK_FALL_DB_PER_SEC = 26;
const ISO_31_BANDS = AA.ISO_31_BANDS;
const LOG_31_LABELS = [
  "20", "", "", "40", "50", "", "80", "100", "", "160", "200", "", "315", "400", "",
  "630", "800", "", "1.2k", "1.6k", "", "2.5k", "3.1k", "", "5k", "6.3k", "", "10k",
  "12k", "16k", "20k",
];

const WF_WIDTH = 540;
const WF_HEIGHT = 204;
const WF_COLS_PER_SEC = 30; // Exact 18.0s window matching offscreen 30 cols/sec ring buffer
const WF_MAX_DB = -24;
const WF_GAMMA = 0.72;

function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

function formatDurationPrecise(sec) {
  const s = Math.max(0, sec || 0);
  const m = Math.floor(s / 60);
  const rem = (s - m * 60).toFixed(1).padStart(4, "0");
  return `${m}:${rem}`;
}

function formatBitDepthLabel(declared, effective, isZeroPadded) {
  return AA.formatBitDepthLabel(declared, effective, isZeroPadded);
}

function buildPaletteLut(stops) {
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (t >= stops[k].t && t <= stops[k + 1].t) {
        s0 = stops[k];
        s1 = stops[k + 1];
        break;
      }
    }
    const f = s1.t > s0.t ? (t - s0.t) / (s1.t - s0.t) : 0;
    lut[i * 3] = Math.round(s0.r + (s1.r - s0.r) * f);
    lut[i * 3 + 1] = Math.round(s0.g + (s1.g - s0.g) * f);
    lut[i * 3 + 2] = Math.round(s0.b + (s1.b - s0.b) * f);
  }
  return lut;
}

const WF_PALETTES = {
  inferno: {
    lut: buildPaletteLut([
      { t: 0.0, r: 24, g: 24, b: 24 },
      { t: 0.14, r: 44, g: 24, b: 92 },
      { t: 0.32, r: 126, g: 30, b: 142 },
      { t: 0.52, r: 212, g: 54, b: 86 },
      { t: 0.72, r: 248, g: 132, b: 36 },
      { t: 0.88, r: 254, g: 214, b: 68 },
      { t: 1.0, r: 255, g: 253, b: 238 },
    ]),
    legend: [
      [0.0, "rgb(255,253,238)"],
      [0.12, "rgb(254,214,68)"],
      [0.28, "rgb(248,132,36)"],
      [0.48, "rgb(212,54,86)"],
      [0.68, "rgb(126,30,142)"],
      [0.86, "rgb(44,24,92)"],
      [1.0, "rgb(24,24,24)"],
    ],
  },
  foobar: {
    lut: buildPaletteLut([
      { t: 0.0, r: 24, g: 24, b: 24 },
      { t: 0.16, r: 22, g: 48, b: 102 },
      { t: 0.38, r: 34, g: 106, b: 184 },
      { t: 0.62, r: 66, g: 178, b: 232 },
      { t: 0.84, r: 168, g: 226, b: 252 },
      { t: 1.0, r: 255, g: 255, b: 255 },
    ]),
    legend: [
      [0.0, "rgb(255,255,255)"],
      [0.16, "rgb(168,226,252)"],
      [0.38, "rgb(66,178,232)"],
      [0.62, "rgb(34,106,184)"],
      [0.84, "rgb(22,48,102)"],
      [1.0, "rgb(24,24,24)"],
    ],
  },
  spek: {
    lut: buildPaletteLut([
      { t: 0.0, r: 24, g: 24, b: 24 },
      { t: 0.14, r: 22, g: 42, b: 128 },
      { t: 0.32, r: 20, g: 148, b: 198 },
      { t: 0.5, r: 38, g: 192, b: 102 },
      { t: 0.68, r: 238, g: 212, b: 42 },
      { t: 0.85, r: 236, g: 68, b: 36 },
      { t: 1.0, r: 255, g: 255, b: 255 },
    ]),
    legend: [
      [0.0, "rgb(255,255,255)"],
      [0.15, "rgb(236,68,36)"],
      [0.32, "rgb(238,212,42)"],
      [0.5, "rgb(38,192,102)"],
      [0.68, "rgb(20,148,198)"],
      [0.86, "rgb(22,42,128)"],
      [1.0, "rgb(24,24,24)"],
    ],
  },
  viridis: {
    lut: buildPaletteLut([
      { t: 0.0, r: 24, g: 24, b: 24 },
      { t: 0.18, r: 62, g: 46, b: 118 },
      { t: 0.38, r: 46, g: 120, b: 148 },
      { t: 0.58, r: 36, g: 174, b: 138 },
      { t: 0.78, r: 132, g: 216, b: 84 },
      { t: 1.0, r: 254, g: 234, b: 42 },
    ]),
    legend: [
      [0.0, "rgb(254,234,42)"],
      [0.22, "rgb(132,216,84)"],
      [0.42, "rgb(36,174,138)"],
      [0.62, "rgb(46,120,148)"],
      [0.82, "rgb(62,46,118)"],
      [1.0, "rgb(24,24,24)"],
    ],
  },
  mono: {
    lut: buildPaletteLut([
      { t: 0.0, r: 24, g: 24, b: 24 },
      { t: 0.26, r: 66, g: 80, b: 96 },
      { t: 0.54, r: 120, g: 142, b: 164 },
      { t: 0.8, r: 188, g: 208, b: 228 },
      { t: 1.0, r: 250, g: 253, b: 255 },
    ]),
    legend: [
      [0.0, "rgb(250,253,255)"],
      [0.2, "rgb(188,208,228)"],
      [0.46, "rgb(120,142,164)"],
      [0.74, "rgb(66,80,96)"],
      [1.0, "rgb(24,24,24)"],
    ],
  },
};

function mapDbToLutIndex(db, floorDb) {
  const span = WF_MAX_DB - floorDb;
  const linear = Math.max(0, Math.min(1, (db - floorDb) / span));
  if (linear <= 0) return 0;
  return Math.round(Math.pow(linear, WF_GAMMA) * 255);
}

function esc(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function isKnownLossyCodec(codec) {
  const c = (codec || "").toUpperCase();
  return (
    c === "AAC-LC" ||
    c === "AAC" ||
    c === "HE-AAC" ||
    c === "HE-AAC V2" ||
    c === "OPUS" ||
    c === "VORBIS" ||
    c === "MP3" ||
    c === "DOLBY DIGITAL" ||
    c === "DOLBY DIGITAL+"
  );
}

function isKnownLosslessCodec(codec) {
  const c = (codec || "").toUpperCase();
  return c === "FLAC" || c === "WAV" || c === "ALAC" || c === "AIFF";
}

const canvasMetrics = new WeakMap();
const canvasResizeObserver =
  typeof ResizeObserver !== "undefined"
    ? new ResizeObserver((entries) => {
        const staticProbesToRedraw = new Set();
        for (const entry of entries) {
          const el = entry.target;
          const w = Math.round(entry.contentRect.width);
          const h = Math.round(entry.contentRect.height);
          if (w > 0 && h > 0) {
            const prev = canvasMetrics.get(el);
            if (!prev || prev.w !== w || prev.h !== h) {
              canvasMetrics.set(el, { w, h, dpr: 0 });
              if (el._probeRef && el._probeRef.isFullScan && el._probeRef.fullScanData) {
                staticProbesToRedraw.add(el._probeRef);
              }
            }
          }
        }
        for (const probe of staticProbesToRedraw) {
          probe.renderFullScanStatic();
        }
      })
    : null;

function syncCanvasDpr(canvasEl, context, fallbackW, fallbackH) {
  const dpr = window.devicePixelRatio || 1;
  let meta = canvasMetrics.get(canvasEl);
  if (!meta) {
    const cssW = canvasEl.clientWidth || fallbackW;
    const cssH = canvasEl.clientHeight || fallbackH;
    meta = { w: cssW, h: cssH, dpr: 0 };
    if (canvasEl.clientWidth > 0 && canvasEl.clientHeight > 0) {
      canvasMetrics.set(canvasEl, meta);
    }
  }
  const targetW = Math.round(meta.w * dpr);
  const targetH = Math.round(meta.h * dpr);
  if (canvasEl.width !== targetW || canvasEl.height !== targetH || meta.dpr !== dpr) {
    if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
      canvasEl.width = targetW;
      canvasEl.height = targetH;
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    meta.dpr = dpr;
  }
  return { w: meta.w, h: meta.h };
}

// Delegated to shared AudioAnalyzer module (audio_analyzer.js)
const sanitizeFftSize = AA.sanitizeFftSize;
const resampleMaxHold = AA.resampleMaxHold;
const estimateTruePeakAbs = AA.estimateTruePeakAbs;
const detectCutoffHz = AA.detectCutoffHz;
const downsampleToArray = AA.downsampleToArray;
const computeLog31ToArray = AA.computeLog31ToArray;

function updateBottomStatusBar() {
  const audibleCount = cachedTabs.filter((t) => t.audible).length;
  const trackedTabs = cachedTabs.filter((t) => t.telemetry);
  const topBitrate = trackedTabs.reduce(
    (max, t) => Math.max(max, t.telemetry?.avgKbps || 0),
    0
  );
  const srText = sharedAudioCtx ? `${sharedAudioCtx.sampleRate} Hz` : "48000 Hz";
  document.getElementById("dashStatusLeft").textContent =
    `Audible: ${audibleCount} | Streams: ${trackedTabs.length} | FFT Probes: ${probes.size} | Peak: ${topBitrate ? `${topBitrate} kbps` : "—"}`;
  const firstProbe = probes.values().next().value;
  const fftLabel = firstProbe ? `${firstProbe.fftSize}-pt` : `${DEFAULT_FFT_SIZE}-pt`;
  document.getElementById("dashStatusRight").textContent =
    `Stereo L/R + M/S FFT ${fftLabel} | ${srText} | EBU R128 + DR14 | Compare A/B`;
}

// ---------- SpectralProbe ----------

class SpectralProbe {
  constructor(options) {
    this.id = options.id;
    this.seq = options.seq || 0;
    this.isRemote = Boolean(options.isRemote);
    this.isFullScan = Boolean(options.isFullScan);
    this.isDroppedFile = Boolean(options.isDroppedFile);
    this.droppedFile = options.droppedFile || null; // Lightweight File reference (avoids RAM bloat)
    this.fullScanData = options.fullScanData || null;
    this.rawLabel = options.rawLabel || "Tab audio";
    this.linkedTabId = options.linkedTabId ?? null;
    this.spectrumScale = options.spectrumScale || userPrefs.spectrumScale || "lin";
    this.channelMode = AA.sanitizeChannelMode(options.channelMode || userPrefs.channelMode || "lr");

    this.stream = options.stream || null;
    this.audioNodes = options.audioNodes || [];
    this.fftAnalyserL = options.fftAnalyserL || null;
    this.fftAnalyserR = options.fftAnalyserR || null;
    this.fftAnalyserM = options.fftAnalyserM || null;
    this.fftAnalyserS = options.fftAnalyserS || null;
    this.analyserL = options.analyserL || null;
    this.analyserR = options.analyserR || null;
    this.kAnalyserL = options.kAnalyserL || null;
    this.kAnalyserR = options.kAnalyserR || null;
    this.fftSize = sanitizeFftSize(options.fftSize || userPrefs.fftSize || DEFAULT_FFT_SIZE);
    this.sampleRate = options.sampleRate || 48000;

    if (this.fftAnalyserL && this.fftAnalyserR) {
      const bins = this.fftAnalyserL.frequencyBinCount;
      const tSize = options.timeFftSize || TIME_FFT_SIZE;
      this._initLocalModeBuffers(bins);
      this.timeDataL = new Float32Array(tSize);
      this.timeDataR = new Float32Array(tSize);
      this.kTimeDataL = new Float32Array(tSize);
      this.kTimeDataR = new Float32Array(tSize);
    } else {
      this.freqData = null;
      this.freqDataByMode = null;
      this.freqDataL = null;
      this.freqDataR = null;
      this.timeDataL = null;
      this.timeDataR = null;
      this.kTimeDataL = null;
      this.kTimeDataR = null;
      this.maxHold = null;
      this.maxHoldByMode = null;
      this.avgAccum = null;
      this.avgAccumByMode = null;
      this.avgSpec = null;
      this.avgSpecByMode = null;
    }

    this.totalFrames = 0;
    this.activeFrames = 0;
    this.overallMaxDb = -160;
    this.cutoffHz = null;
    this.isBrickwall = false;
    this.activeSeconds = 0;
    this.drmSilentWarning = false;

    this.rawPeakL = -100;
    this.rawPeakR = -100;
    this.rawRmsL = -100;
    this.rawRmsR = -100;
    this.truePeakDbtp = -100;
    this.maxTruePeakDbtp = -140;
    this.crestDb = null;
    this.phaseCorr = null;
    this.momentaryLufs = null;
    this.shortTermLufs = null;
    this.maxShortTermLufs = null;
    this.integratedLufs = null;
    this.lraLu = null;
    this.plrDb = null;
    this.ebuTracker = new AA.EbuR128Tracker(ANALYSIS_MS);
    this.drTracker = new AA.Dr14Tracker(ANALYSIS_MS);

    this.smoothPeakL = -100;
    this.smoothPeakR = -100;
    this.smoothRmsL = -100;
    this.smoothRmsR = -100;
    this.heldPeakL = -100;
    this.heldPeakR = -100;
    this.smoothPhase = 0;
    this.hasPhase = false;

    this.remoteTarget = null;
    this.lastRemoteTs = 0;
    this.lastRemoteActiveSec = 0;
    this.lastRemoteResetSeq = null;

    this.lastTrackKey = "";

    this.smoothLive = null;
    this.smoothMax = null;
    this.peakCaps = null;
    this.smoothCutoffHz = null;
    this.scratchLiveBins = new Float32Array(DISPLAY_BINS);
    this.scratchMaxBins = new Float32Array(DISPLAY_BINS);
    this.scratchLogLive = new Float32Array(ISO_31_BANDS.length);
    this.scratchLogMax = new Float32Array(ISO_31_BANDS.length);

    this.wfCanvas = document.createElement("canvas");
    this.wfCanvas.width = WF_WIDTH;
    this.wfCanvas.height = WF_HEIGHT;
    this.wfCtx = this.wfCanvas.getContext("2d", { alpha: false });
    this.wfColImg = this.wfCtx.createImageData(1, WF_HEIGHT);
    this.wfFullImg = this.wfCtx.createImageData(WF_WIDTH, WF_HEIGHT);
    this.wfDbBuffer = new Float32Array(WF_WIDTH * WF_HEIGHT).fill(-140);
    this.wfDbBufferByMode = {
      lr: this.wfDbBuffer,
      mid: new Float32Array(WF_WIDTH * WF_HEIGHT).fill(-140),
      side: new Float32Array(WF_WIDTH * WF_HEIGHT).fill(-140),
    };
    this.wfColRaw = new Float32Array(WF_HEIGHT);
    this.wfWriteCol = 0; // Circular ring-buffer head
    this.wfPendingBins = null;
    this.wfPendingByMode = { lr: null, mid: null, side: null };
    this.wfAccumSec = 0;
    this.wfHasData = false;
    this.wfPaletteName = options.wfPaletteName || userPrefs.wfPaletteName || "inferno";
    this.wfMinDb = options.wfMinDb ?? userPrefs.wfMinDb ?? -105;
    this.wfHover = { active: false, normX: 0, normY: 0 };
    this._barGrad = null;
    this._barGradH = -1;
    this._legendGrad = null;
    this._legendKey = "";
    this._uiTickCounter = 0;

    this.clearWaterfall();
    this._buildDom();
    this.syncTabLinkOptions();
    this.updateHeaderTitle();

    if (this.isFullScan && this.fullScanData) {
      this.applyFullScanData(this.fullScanData);
    }
  }

  _buildDom() {
    const el = document.createElement("div");
    el.className = "probe-card";
    el.dataset.probeId = this.id;

    const badgeText = this.isDroppedFile
      ? "LOCAL FILE"
      : this.isFullScan
      ? "FULL SCAN"
      : this.isRemote
      ? "POPUP"
      : `#${this.seq}`;
    const badgeClass = this.isDroppedFile
      ? "probe-badge is-drop"
      : this.isFullScan
      ? "probe-badge is-fullscan"
      : this.isRemote
      ? "probe-badge is-popup"
      : "probe-badge";

    el.innerHTML = `
      <div class="probe-head">
        <div class="probe-title-wrap">
          <span class="${badgeClass}">${badgeText}</span>
          <div class="probe-name js-probe-name"></div>
        </div>
        <div class="probe-controls">
          ${
            this.isRemote || this.isFullScan
              ? ""
              : `<select class="probe-link-select js-link-select" title="Link to a tab to display track name & cross-check Layer 1 bitrate"></select>`
          }
          <button class="btn-ghost btn-sm js-probe-cmp" title="Select probe for A/B spectrum & delta comparison">Compare A/B</button>
          <button class="btn-ghost btn-sm js-probe-copy" title="Copy forensic audio spec summary to clipboard">Copy Spec</button>
          ${this.isFullScan ? "" : `<button class="btn-ghost btn-sm js-probe-reset">Reset</button>`}
          <button class="btn-danger btn-sm js-probe-stop">${this.isFullScan ? "Close" : "Stop"}</button>
        </div>
      </div>

      <div class="probe-body">
        <div class="dual-charts">
          <div class="chart-pane">
            <div class="chart-pane-head">
              <span>Spectrum (FFT + Max-Hold)</span>
              <div style="display:inline-flex;align-items:center;gap:5px;">
                <div class="seg-group" title="Channel Matrix: L/R Stereo Max, MID (L+R), SIDE (L-R)">
                  <button class="seg-btn active js-ch-lr">L/R</button>
                  <button class="seg-btn js-ch-mid">MID</button>
                  <button class="seg-btn js-ch-side">SIDE</button>
                </div>
                <div class="seg-group" title="Switch frequency axis scale">
                  <button class="seg-btn active js-scale-lin">LIN</button>
                  <button class="seg-btn js-scale-log">LOG</button>
                </div>
              </div>
            </div>
            <canvas class="probe-canvas js-bar-canvas" width="540" height="182"></canvas>
            <canvas class="probe-meter-canvas js-meter-canvas" width="540" height="38"></canvas>
            <div class="ebu-strip" title="EBU R128 Broadcast Loudness Metrics">
              <div class="ebu-cell">I: <strong class="js-ebu-int">—</strong></div>
              <div class="ebu-cell"><span class="js-ebu-st-lbl">${this.isFullScan ? "MaxS" : "S"}</span>: <strong class="js-ebu-st">—</strong></div>
              <div class="ebu-cell">LRA: <strong class="js-ebu-lra">—</strong></div>
              <div class="ebu-cell">PLR: <strong class="js-ebu-plr">—</strong></div>
            </div>
          </div>
          <div class="chart-pane">
            <div class="chart-pane-head">
              <span class="js-wf-title">Waterfall Spectrogram (Spek)</span>
              <div class="pane-head-tools">
                <select class="win-select js-wf-fft" title="FFT window size (frequency vs. time resolution)">
                  <option value="512">512</option>
                  <option value="1024">1024</option>
                  <option value="2048">2048</option>
                  <option value="4096" selected>4096</option>
                  <option value="8192">8192</option>
                  <option value="16384">16384</option>
                </select>
                <select class="win-select js-wf-palette" title="Waterfall color palette">
                  <option value="inferno" selected>Inferno</option>
                  <option value="foobar">Foobar</option>
                  <option value="spek">Spek</option>
                  <option value="viridis">Viridis</option>
                  <option value="mono">Mono</option>
                </select>
                <select class="win-select js-wf-floor" title="Dynamic noise floor (dB)">
                  <option value="-90">-90 dB</option>
                  <option value="-105" selected>-105 dB</option>
                  <option value="-120">-120 dB</option>
                </select>
              </div>
            </div>
            <canvas class="probe-wf-canvas js-wf-canvas" width="540" height="243"></canvas>
          </div>
        </div>

        <div class="fft-meta">
          <div class="fft-meta-item">Cutoff: <strong class="js-cutoff">—</strong></div>
          <div class="fft-meta-item">Sample: <strong class="js-sample-time">0.0s</strong></div>
          <div class="fft-meta-item js-bitrate-ref">Layer 1: <strong>Unlinked</strong></div>
          <div class="fft-meta-item">Rate: <strong class="js-sr">${(this.sampleRate / 1000).toFixed(1)} kHz</strong></div>
        </div>

        <div class="verdict js-verdict">Starting spectral analysis...</div>
      </div>
    `;

    this.el = el;
    this.nameEl = el.querySelector(".js-probe-name");
    this.wfTitleEl = el.querySelector(".js-wf-title");
    this.linkSelectEl = el.querySelector(".js-link-select");
    this.cmpBtn = el.querySelector(".js-probe-cmp");
    this.btnChLr = el.querySelector(".js-ch-lr");
    this.btnChMid = el.querySelector(".js-ch-mid");
    this.btnChSide = el.querySelector(".js-ch-side");
    this.btnLin = el.querySelector(".js-scale-lin");
    this.btnLog = el.querySelector(".js-scale-log");
    this.barCanvas = el.querySelector(".js-bar-canvas");
    this.barCtx = this.barCanvas.getContext("2d", { alpha: false });
    this.meterCanvas = el.querySelector(".js-meter-canvas");
    this.meterCtx = this.meterCanvas.getContext("2d", { alpha: false });
    this.wfViewCanvas = el.querySelector(".js-wf-canvas");
    this.wfViewCtx = this.wfViewCanvas.getContext("2d", { alpha: false });
    if (canvasResizeObserver) {
      this.barCanvas._probeRef = this;
      this.meterCanvas._probeRef = this;
      this.wfViewCanvas._probeRef = this;
      canvasResizeObserver.observe(this.barCanvas);
      canvasResizeObserver.observe(this.meterCanvas);
      canvasResizeObserver.observe(this.wfViewCanvas);
    }
    this.cutoffEl = el.querySelector(".js-cutoff");
    this.sampleTimeEl = el.querySelector(".js-sample-time");
    this.bitrateRefEl = el.querySelector(".js-bitrate-ref");
    this.srEl = el.querySelector(".js-sr");
    this.verdictEl = el.querySelector(".js-verdict");
    this.ebuIntEl = el.querySelector(".js-ebu-int");
    this.ebuStLblEl = el.querySelector(".js-ebu-st-lbl");
    this.ebuStEl = el.querySelector(".js-ebu-st");
    this.ebuLraEl = el.querySelector(".js-ebu-lra");
    this.ebuPlrEl = el.querySelector(".js-ebu-plr");

    this.wfFftSelect = el.querySelector(".js-wf-fft");
    if (this.wfFftSelect) {
      this.wfFftSelect.value = String(this.fftSize);
      this.wfFftSelect.addEventListener("change", (e) => {
        this.setFftSize(Number(e.target.value));
      });
    }

    this._syncChannelModeButtons();
    this.btnChLr.addEventListener("click", () => this.setChannelMode("lr"));
    this.btnChMid.addEventListener("click", () => this.setChannelMode("mid"));
    this.btnChSide.addEventListener("click", () => this.setChannelMode("side"));

    this.btnLin.classList.toggle("active", this.spectrumScale === "lin");
    this.btnLog.classList.toggle("active", this.spectrumScale === "log");
    this.btnLin.addEventListener("click", () => this.setSpectrumScale("lin"));
    this.btnLog.addEventListener("click", () => this.setSpectrumScale("log"));

    if (this.cmpBtn) {
      this.cmpBtn.addEventListener("click", () => toggleProbeInCompare(this.id));
    }

    this.wfPaletteSelect = el.querySelector(".js-wf-palette");
    this.wfPaletteSelect.value = this.wfPaletteName;
    this.wfPaletteSelect.addEventListener("change", (e) => {
      this.wfPaletteName = e.target.value;
      userPrefs.wfPaletteName = this.wfPaletteName;
      AA.savePrefs({ wfPaletteName: this.wfPaletteName });
      this.repaintWaterfallFromDbBuffer();
      if (this.isFullScan) this.renderFullScanStatic();
    });

    this.wfFloorSelect = el.querySelector(".js-wf-floor");
    this.wfFloorSelect.value = String(this.wfMinDb);
    this.wfFloorSelect.addEventListener("change", (e) => {
      this.wfMinDb = Number(e.target.value) || -105;
      userPrefs.wfMinDb = this.wfMinDb;
      AA.savePrefs({ wfMinDb: this.wfMinDb });
      this.repaintWaterfallFromDbBuffer();
      if (this.isFullScan) this.renderFullScanStatic();
    });

    const copyBtn = el.querySelector(".js-probe-copy");
    if (copyBtn) {
      copyBtn.addEventListener("click", () => this.copySpecToClipboard(copyBtn));
    }

    this._onWfMouseMove = (e) => {
      const rect = this.wfViewCanvas.getBoundingClientRect();
      const { padLeft, padTop, plotW, plotH } = this._getWaterfallLayout(rect.width, rect.height);
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;

      if (mx >= padLeft && mx <= padLeft + plotW && my >= padTop && my <= padTop + plotH) {
        this.wfHover.active = true;
        this.wfHover.normX = Math.max(0, Math.min(1, (mx - padLeft) / plotW));
        this.wfHover.normY = Math.max(0, Math.min(1, (my - padTop) / plotH));
      } else {
        this.wfHover.active = false;
      }
      if (this.isFullScan) {
        this.drawWaterfallChart(this.sampleRate / 2);
      }
    };

    this._onWfMouseLeave = () => {
      this.wfHover.active = false;
      if (this.isFullScan) {
        this.drawWaterfallChart(this.sampleRate / 2);
      }
    };

    this.wfViewCanvas.addEventListener("mousemove", this._onWfMouseMove);
    this.wfViewCanvas.addEventListener("mouseleave", this._onWfMouseLeave);

    if (this.linkSelectEl) {
      this.linkSelectEl.addEventListener("change", () => {
        const val = this.linkSelectEl.value;
        this.linkedTabId = val ? Number(val) : null;
        this.lastTrackKey = this._getCurrentLinkedTrackKey();
        this.updateHeaderTitle();
        this.updateTextUi();
        renderTabs(cachedTabs);
      });
    }

    const resetBtn = el.querySelector(".js-probe-reset");
    if (resetBtn) {
      resetBtn.addEventListener("click", () => {
        this.resetAll();
        if (this.isRemote) {
          chrome.runtime.sendMessage({ target: "background", type: "RESET_FFT" });
        }
      });
    }

    el.querySelector(".js-probe-stop").addEventListener("click", () => {
      if (this.isRemote) {
        chrome.runtime.sendMessage({ target: "background", type: "STOP_FFT" });
      }
      removeProbe(this.id);
    });
  }

  _initLocalModeBuffers(bins) {
    this.freqDataByMode = {
      lr: new Float32Array(bins),
      mid: new Float32Array(bins),
      side: new Float32Array(bins),
    };
    this.freqDataL = new Float32Array(bins);
    this.freqDataR = new Float32Array(bins);
    this.maxHoldByMode = {
      lr: new Float32Array(bins).fill(-140),
      mid: new Float32Array(bins).fill(-140),
      side: new Float32Array(bins).fill(-140),
    };
    this.avgAccumByMode = {
      lr: new Float64Array(bins),
      mid: new Float64Array(bins),
      side: new Float64Array(bins),
    };
    this.avgSpecByMode = {
      lr: new Float32Array(bins).fill(-140),
      mid: new Float32Array(bins).fill(-140),
      side: new Float32Array(bins).fill(-140),
    };
    this.freqData = this.freqDataByMode[this.channelMode];
    this.maxHold = this.maxHoldByMode[this.channelMode];
    this.avgAccum = this.avgAccumByMode[this.channelMode];
    this.avgSpec = this.avgSpecByMode[this.channelMode];
  }

  _syncChannelModeButtons() {
    if (!this.btnChLr) return;
    this.btnChLr.classList.toggle("active", this.channelMode === "lr");
    this.btnChMid.classList.toggle("active", this.channelMode === "mid");
    this.btnChSide.classList.toggle("active", this.channelMode === "side");
  }

  getFullScanModeData() {
    if (!this.fullScanData) return null;
    if (this.fullScanData.modes && this.fullScanData.modes[this.channelMode]) {
      return this.fullScanData.modes[this.channelMode];
    }
    return this.fullScanData;
  }

  setChannelMode(mode, syncCompare = true) {
    const valid = AA.sanitizeChannelMode(mode);
    this.channelMode = valid;
    userPrefs.channelMode = valid;
    AA.savePrefs({ channelMode: valid });
    this._syncChannelModeButtons();

    this.smoothLive = null;
    this.smoothMax = null;
    this.peakCaps = null;
    this.smoothCutoffHz = null;

    if (this.isFullScan && this.fullScanData) {
      const m = this.getFullScanModeData();
      this.cutoffHz = m?.cutoffHz ?? null;
      this.smoothCutoffHz = m?.cutoffHz ?? null;
      this.isBrickwall = Boolean(m?.isBrickwall);
      this.loadFullScanWaterfall(m?.wfCols || this.fullScanData.wfCols);
      this.updateTextUi();
      this.renderFullScanStatic();
      if (syncCompare && isProbeInCompare(this.id)) renderComparePanel(true);
      return;
    }

    if (this.isRemote) {
      chrome.runtime.sendMessage(
        { target: "background", type: "SET_CHANNEL_MODE", channelMode: valid },
        () => {
          chrome.runtime.sendMessage(
            { target: "background", type: "GET_FFT_STATE" },
            (state) => {
              if (chrome.runtime.lastError) return;
              if (state?.capturing && Array.isArray(state.wfHistory)) {
                this.hydrateWaterfall(state.wfHistory);
              }
            }
          );
        }
      );
      if (syncCompare && isProbeInCompare(this.id)) renderComparePanel(true);
      return;
    }

    if (this.freqDataByMode && this.maxHoldByMode) {
      this.freqData = this.freqDataByMode[valid];
      this.maxHold = this.maxHoldByMode[valid];
      this.avgAccum = this.avgAccumByMode[valid];
      this.avgSpec = this.avgSpecByMode[valid];
      this.wfDbBuffer = this.wfDbBufferByMode[valid];
      this.wfPendingBins = this.wfPendingByMode[valid];
      this.repaintWaterfallFromDbBuffer();

      if (this.avgSpec && this.avgAccum && this.activeFrames > 0) {
        const invFrames = 1 / this.activeFrames;
        for (let i = 0; i < this.avgSpec.length; i++) {
          this.avgSpec[i] = this.avgAccum[i] * invFrames;
        }
      }
      const res = detectCutoffHz(
        this.maxHold,
        this.sampleRate,
        this.fftSize,
        this.activeFrames > 0 ? this.avgSpec : null
      );
      this.cutoffHz = res.cutoffHz;
      this.smoothCutoffHz = res.cutoffHz;
      this.isBrickwall = res.isBrickwall;
      this.updateTextUi();
    }
    if (syncCompare && isProbeInCompare(this.id)) renderComparePanel(true);
  }

  setFftSize(newSize) {
    const valid = sanitizeFftSize(newSize);
    const prevFftSize = this.fftSize;
    this.fftSize = valid;
    userPrefs.fftSize = valid;
    AA.savePrefs({ fftSize: valid });
    if (this.wfFftSelect) this.wfFftSelect.value = String(valid);

    if (this.isRemote) {
      chrome.runtime.sendMessage({
        target: "background",
        type: "SET_FFT_SIZE",
        fftSize: valid,
      });
      updateBottomStatusBar();
      return;
    }

    if (this.isDroppedFile && this.droppedFile) {
      rescanDroppedProbe(this, valid);
      return;
    }

    if (this.isFullScan && this.linkedTabId != null) {
      runFullTrackScanForTab(this.linkedTabId, null, valid);
      return;
    }

    if (this.fftAnalyserL && this.fftAnalyserR && this.maxHoldByMode) {
      const prevMaxByMode = { ...this.maxHoldByMode };
      const prevAvgByMode = {};
      for (const m of ["lr", "mid", "side"]) {
        if (this.avgSpecByMode[m] && this.avgAccumByMode[m] && this.activeFrames > 0) {
          const invFrames = 1 / this.activeFrames;
          for (let i = 0; i < this.avgSpecByMode[m].length; i++) {
            this.avgSpecByMode[m][i] = this.avgAccumByMode[m][i] * invFrames;
          }
          prevAvgByMode[m] = this.avgSpecByMode[m];
        }
      }

      this.fftAnalyserL.fftSize = valid;
      this.fftAnalyserR.fftSize = valid;
      if (this.fftAnalyserM) this.fftAnalyserM.fftSize = valid;
      if (this.fftAnalyserS) this.fftAnalyserS.fftSize = valid;
      const bins = this.fftAnalyserL.frequencyBinCount;

      this._initLocalModeBuffers(bins);
      for (const m of ["lr", "mid", "side"]) {
        this.maxHoldByMode[m] = resampleMaxHold(prevMaxByMode[m], prevFftSize, bins, valid);
        if (prevAvgByMode[m] && this.activeFrames > 0) {
          this.avgSpecByMode[m] = resampleMaxHold(prevAvgByMode[m], prevFftSize, bins, valid);
          for (let i = 0; i < bins; i++) {
            this.avgAccumByMode[m][i] = this.avgSpecByMode[m][i] * this.activeFrames;
          }
        }
      }
      this.wfPendingBins = null;
      this.wfPendingByMode = { lr: null, mid: null, side: null };

      const res = detectCutoffHz(
        this.maxHold,
        this.sampleRate,
        this.fftSize,
        this.activeFrames > 0 ? this.avgSpec : null
      );
      if (res.cutoffHz) {
        this.cutoffHz = res.cutoffHz;
        this.isBrickwall = res.isBrickwall;
      }
      this.updateTextUi();
    }
    updateBottomStatusBar();
  }

  applyFullScanData(resp) {
    this.isFullScan = true;
    this.fullScanData = resp;
    this.fftSize = sanitizeFftSize(resp.fftSize || this.fftSize);
    if (this.wfFftSelect) this.wfFftSelect.value = String(this.fftSize);
    this.sampleRate = resp.sampleRate || 48000;
    const mData = resp.modes?.[this.channelMode] || resp;
    this.cutoffHz = mData.cutoffHz ?? null;
    this.smoothCutoffHz = mData.cutoffHz ?? null;
    this.isBrickwall = Boolean(mData.isBrickwall);
    this.activeSeconds = resp.duration || resp.activeSeconds || 0;

    this.smoothPeakL = resp.peakLDbfs ?? -100;
    this.smoothPeakR = resp.peakRDbfs ?? -100;
    this.smoothRmsL = resp.rmsLDbfs ?? -100;
    this.smoothRmsR = resp.rmsRDbfs ?? -100;
    this.heldPeakL = this.smoothPeakL;
    this.heldPeakR = this.smoothPeakR;
    this.truePeakDbtp = resp.truePeakDbtp ?? -100;
    this.maxTruePeakDbtp = resp.maxTruePeakDbtp ?? resp.truePeakDbtp ?? -100;
    this.crestDb = resp.crestDb ?? null;
    this.phaseCorr = resp.phaseCorr ?? null;
    this.smoothPhase = resp.phaseCorr ?? 0;
    this.hasPhase = resp.phaseCorr != null;
    this.momentaryLufs = resp.momentaryLufs ?? null;
    this.shortTermLufs = resp.shortTermLufs ?? null;
    this.maxShortTermLufs = resp.maxShortTermLufs ?? resp.shortTermLufs ?? null;
    this.integratedLufs = resp.integratedLufs ?? null;
    this.lraLu = resp.lraLu ?? null;
    this.plrDb = resp.plrDb ?? null;

    this.wfTitleEl.textContent = `Full-Track Spectrogram (0:00 → ${formatDuration(resp.duration)})`;
    this.updateHeaderTitle();
    this.loadFullScanWaterfall(mData.wfCols || resp.wfCols);
    this.updateTextUi();
    this.renderFullScanStatic();
    if (isProbeInCompare(this.id)) renderComparePanel(true);
  }

  async copySpecToClipboard(btnEl) {
    const linkedTab = this.getLinkedTab();
    const fs = this.fullScanData;
    const t = linkedTab?.telemetry;
    const text = AA.formatSpecSummary({
      title: this.nameEl?.textContent || this.rawLabel,
      codec: (fs?.codecVerified && fs.codec) || (this.isDroppedFile ? fs?.codec : t?.codec || fs?.codec) || "",
      avgKbps: (this.isDroppedFile ? fs?.avgKbps : t?.avgKbps || fs?.avgKbps) || 0,
      nativeBitDepth: fs?.nativeBitDepth || t?.nativeBitDepth || 0,
      effectiveBitDepth: fs?.effectiveBitDepth || t?.effectiveBitDepth || 0,
      isZeroPadded: Boolean(fs?.isZeroPadded || t?.isZeroPadded),
      nativeSampleRate: fs?.nativeSampleRate || t?.nativeSampleRate || 0,
      sampleRate: this.sampleRate,
      vendor: fs?.nativeVendor || t?.nativeVendor || "",
      cutoffHz: this.cutoffHz,
      integratedLufs: this.integratedLufs,
      shortTermLufs: this.isFullScan
        ? (this.maxShortTermLufs ?? this.shortTermLufs)
        : this.shortTermLufs,
      isFullScan: this.isFullScan,
      lraLu: this.lraLu,
      plrDb: this.plrDb,
      truePeakDbtp: this.truePeakDbtp,
      maxTruePeakDbtp: this.maxTruePeakDbtp,
      crestDb: this.crestDb,
      phaseCorr: this.phaseCorr,
      fftSize: this.fftSize,
    });
    try {
      await navigator.clipboard.writeText(text);
      if (btnEl) {
        const prev = btnEl.textContent;
        btnEl.textContent = "Copied!";
        setTimeout(() => {
          btnEl.textContent = prev;
        }, 1400);
      }
    } catch {
      // Clipboard access denied
    }
  }

  loadFullScanWaterfall(wfCols) {
    this.wfDbBuffer.fill(-140);
    this.wfWriteCol = 0;
    if (!Array.isArray(wfCols) || !wfCols.length) {
      this.clearWaterfall();
      return;
    }

    const numSrcCols = wfCols.length;
    for (let col = 0; col < WF_WIDTH; col++) {
      const srcIdx = Math.min(numSrcCols - 1, Math.floor((col / WF_WIDTH) * numSrcCols));
      const freqArr = wfCols[srcIdx];
      const srcLen = freqArr.length;

      for (let y = 0; y < WF_HEIGHT; y++) {
        const freqTop = 1 - y / WF_HEIGHT;
        const freqBot = 1 - (y + 1) / WF_HEIGHT;
        const bStart = Math.max(0, Math.floor(freqBot * (srcLen - 1)));
        const bEnd = Math.min(srcLen - 1, Math.max(bStart, Math.ceil(freqTop * (srcLen - 1))));
        let maxDb = -140;
        for (let b = bStart; b <= bEnd; b++) {
          if (freqArr[b] > maxDb) maxDb = freqArr[b];
        }
        this.wfColRaw[y] = maxDb;
      }

      const colOffset = col * WF_HEIGHT;
      for (let y = 0; y < WF_HEIGHT; y++) {
        let db = this.wfColRaw[y];
        if (y > 0 && this.wfColRaw[y - 1] - 3.5 > db) db = this.wfColRaw[y - 1] - 3.5;
        if (y < WF_HEIGHT - 1 && this.wfColRaw[y + 1] - 3.5 > db) db = this.wfColRaw[y + 1] - 3.5;
        this.wfDbBuffer[colOffset + y] = db;
      }
    }

    this.wfHasData = true;
    this.repaintWaterfallFromDbBuffer();
  }

  renderFullScanStatic() {
    if (!this.fullScanData) return;
    const m = this.getFullScanModeData();
    const nyquist = this.sampleRate / 2;
    this.smoothLive = Float32Array.from(
      this.spectrumScale === "log" ? m.logLiveBins : m.liveBins
    );
    this.smoothMax = Float32Array.from(
      this.spectrumScale === "log" ? m.logMaxBins : m.maxBins
    );
    this.peakCaps = null;

    this.drawBarsChart(nyquist);
    this.drawLevelMeter();
    this.drawWaterfallChart(nyquist);
  }

  setSpectrumScale(scale) {
    this.spectrumScale = scale === "log" ? "log" : "lin";
    userPrefs.spectrumScale = this.spectrumScale;
    AA.savePrefs({ spectrumScale: this.spectrumScale });
    this.btnLin.classList.toggle("active", this.spectrumScale === "lin");
    this.btnLog.classList.toggle("active", this.spectrumScale === "log");
    this.smoothLive = null;
    this.smoothMax = null;
    this.peakCaps = null;
    if (this.isFullScan) {
      this.renderFullScanStatic();
    }
  }

  getLinkedTab() {
    if (this.linkedTabId == null) return null;
    return cachedTabs.find((t) => t.tabId === this.linkedTabId) || null;
  }

  _getCurrentLinkedTrackKey() {
    const tab = this.getLinkedTab();
    const t = tab?.telemetry;
    if (!t?.trackTitle) return "";
    return `${t.trackTitle}::${t.trackArtist || ""}`;
  }

  syncTabLinkOptions() {
    if (!this.linkSelectEl) return;

    const currentVal = this.linkedTabId != null ? String(this.linkedTabId) : "";
    const options = [`<option value="">-- Link to tab (optional) --</option>`];
    let stillExists = false;

    for (const tab of cachedTabs) {
      const idStr = String(tab.tabId);
      if (idStr === currentVal) stillExists = true;
      const t = tab.telemetry;
      const rateSuffix = t && t.avgKbps > 0 ? ` ${t.avgKbps}k` : "";
      const suffix = t ? ` [${t.codec}${rateSuffix}]` : tab.audible ? " [LIVE]" : "";
      const shortTitle =
        tab.title.length > 34 ? `${tab.title.slice(0, 34)}…` : tab.title;
      options.push(`<option value="${idStr}">${esc(shortTitle + suffix)}</option>`);
    }

    if (currentVal && !stillExists) {
      this.linkedTabId = null;
    }

    this.linkSelectEl.innerHTML = options.join("");
    this.linkSelectEl.value = this.linkedTabId != null ? String(this.linkedTabId) : "";
  }

  checkTrackChange() {
    if (this.isRemote || this.isFullScan || this.linkedTabId == null) return;
    const key = this._getCurrentLinkedTrackKey();
    if (!key) return;

    if (!this.lastTrackKey) {
      this.lastTrackKey = key;
      return;
    }

    if (key !== this.lastTrackKey) {
      this.lastTrackKey = key;
      this.resetMaxHoldOnly();
      this.drawWaterfallDivider();
      this.updateHeaderTitle();
    }
  }

  updateHeaderTitle() {
    const tab = this.getLinkedTab();
    const fs = this.fullScanData;
    const vorbisTitle = fs?.tagTitle
      ? `${fs.tagTitle}${fs.tagArtist ? ` — ${fs.tagArtist}` : ""}`
      : "";
    const vendorSuffix = fs?.nativeVendor ? ` | Enc: ${fs.nativeVendor}` : "";
    const albumSuffix = fs?.tagAlbum ? ` | Album: ${fs.tagAlbum}` : "";

    if (tab) {
      const track =
        vorbisTitle ||
        (tab.telemetry?.trackTitle
          ? `${tab.telemetry.trackTitle}${tab.telemetry.trackArtist ? ` — ${tab.telemetry.trackArtist}` : ""}`
          : tab.title);
      this.nameEl.textContent = track;
      const vTip = tab.telemetry?.nativeVendor ? ` | Enc: ${tab.telemetry.nativeVendor}` : vendorSuffix;
      this.nameEl.title = `${tab.title}${vTip}${albumSuffix}`;
    } else if (this.isFullScan) {
      this.nameEl.textContent = vorbisTitle || this.rawLabel;
      this.nameEl.title = `${this.rawLabel}${albumSuffix}${vendorSuffix}`;
    } else {
      this.nameEl.textContent = this.isRemote
        ? `Tab #${this.linkedTabId ?? "?"} (via Popup)`
        : `${this.rawLabel} (Probe #${this.seq})`;
      this.nameEl.title = this.nameEl.textContent;
    }
  }

  clearWaterfall() {
    for (const m of ["lr", "mid", "side"]) {
      if (this.wfDbBufferByMode?.[m]) this.wfDbBufferByMode[m].fill(-140);
      if (this.wfPendingByMode) this.wfPendingByMode[m] = null;
    }
    this.wfDbBuffer.fill(-140);
    this.wfWriteCol = 0;
    this.wfPendingBins = null;
    this.wfCtx.fillStyle = "#181818";
    this.wfCtx.fillRect(0, 0, WF_WIDTH, WF_HEIGHT);
    this.wfAccumSec = 0;
    this.wfHasData = false;
  }

  repaintWaterfallFromDbBuffer() {
    if (!this.wfHasData) {
      this.wfCtx.fillStyle = "#181818";
      this.wfCtx.fillRect(0, 0, WF_WIDTH, WF_HEIGHT);
      return;
    }

    const lut = (WF_PALETTES[this.wfPaletteName] || WF_PALETTES.inferno).lut;
    const data = this.wfFullImg.data;

    for (let col = 0; col < WF_WIDTH; col++) {
      const colOffset = col * WF_HEIGHT;
      for (let y = 0; y < WF_HEIGHT; y++) {
        const db = this.wfDbBuffer[colOffset + y];
        const idx = mapDbToLutIndex(db, this.wfMinDb) * 3;
        const p = (y * WF_WIDTH + col) * 4;
        data[p] = lut[idx];
        data[p + 1] = lut[idx + 1];
        data[p + 2] = lut[idx + 2];
        data[p + 3] = 255;
      }
    }

    this.wfCtx.putImageData(this.wfFullImg, 0, 0);
  }

  drawWaterfallDivider() {
    if (!this.wfHasData) return;
    this.wfCtx.fillStyle = "#3399ff";
    for (let k = 0; k < 2; k++) {
      const col = this.wfWriteCol;
      this.wfDbBuffer.fill(-140, col * WF_HEIGHT, (col + 1) * WF_HEIGHT);
      this.wfCtx.fillRect(col, 0, 1, WF_HEIGHT);
      this.wfWriteCol = (col + 1) % WF_WIDTH;
    }
  }

  _accumulateWaterfallBins(freqArr) {
    if (!freqArr) return;
    if (!this.wfPendingBins || this.wfPendingBins.length !== freqArr.length) {
      this.wfPendingBins = Float32Array.from(freqArr);
    } else {
      for (let i = 0; i < freqArr.length; i++) {
        if (freqArr[i] > this.wfPendingBins[i]) {
          this.wfPendingBins[i] = freqArr[i];
        }
      }
    }
    if (this.freqDataByMode && !this.isRemote) {
      for (const m of ["lr", "mid", "side"]) {
        const src = this.freqDataByMode[m];
        const pend = this.wfPendingByMode[m];
        if (!src) continue;
        if (!pend || pend.length !== src.length) {
          this.wfPendingByMode[m] = Float32Array.from(src);
        } else {
          for (let i = 0; i < src.length; i++) {
            if (src[i] > pend[i]) pend[i] = src[i];
          }
        }
      }
    }
  }

  hydrateWaterfall(historyCols) {
    this.clearWaterfall();
    if (!Array.isArray(historyCols) || !historyCols.length) return;
    const start = Math.max(0, historyCols.length - WF_WIDTH);
    for (let i = start; i < historyCols.length; i++) {
      this.pushWaterfallColumn(historyCols[i], true);
    }
  }

  _writeModeWaterfallCol(freqArr, targetBuf, writeCol, isQuantizedByte = false) {
    const srcLen = freqArr.length;
    const histSpan = MAX_DB - MIN_DB;
    for (let y = 0; y < WF_HEIGHT; y++) {
      const freqTop = 1 - y / WF_HEIGHT;
      const freqBot = 1 - (y + 1) / WF_HEIGHT;
      const bStart = Math.max(0, Math.floor(freqBot * (srcLen - 1)));
      const bEnd = Math.min(srcLen - 1, Math.max(bStart, Math.ceil(freqTop * (srcLen - 1))));

      let maxDb = -140;
      if (isQuantizedByte) {
        let maxByte = 0;
        for (let b = bStart; b <= bEnd; b++) {
          if (freqArr[b] > maxByte) maxByte = freqArr[b];
        }
        maxDb = maxByte > 0 ? MIN_DB + (maxByte / 255) * histSpan : -140;
      } else {
        for (let b = bStart; b <= bEnd; b++) {
          if (freqArr[b] > maxDb) maxDb = freqArr[b];
        }
      }
      this.wfColRaw[y] = maxDb;
    }
    const colOffset = writeCol * WF_HEIGHT;
    for (let y = 0; y < WF_HEIGHT; y++) {
      let db = this.wfColRaw[y];
      if (y > 0 && this.wfColRaw[y - 1] - 3.5 > db) db = this.wfColRaw[y - 1] - 3.5;
      if (y < WF_HEIGHT - 1 && this.wfColRaw[y + 1] - 3.5 > db) db = this.wfColRaw[y + 1] - 3.5;
      targetBuf[colOffset + y] = db;
    }
  }

  pushWaterfallColumn(freqArr, isQuantizedByte = false) {
    if (!freqArr || !freqArr.length) return;
    const data = this.wfColImg.data;
    const lut = (WF_PALETTES[this.wfPaletteName] || WF_PALETTES.inferno).lut;
    const writeCol = this.wfWriteCol;

    if (!this.isRemote && !isQuantizedByte && this.freqDataByMode) {
      for (const m of ["lr", "mid", "side"]) {
        const src = this.wfPendingByMode[m] || this.freqDataByMode[m];
        if (src) this._writeModeWaterfallCol(src, this.wfDbBufferByMode[m], writeCol, false);
      }
    } else {
      this._writeModeWaterfallCol(freqArr, this.wfDbBuffer, writeCol, isQuantizedByte);
    }

    const activeOffset = writeCol * WF_HEIGHT;
    for (let y = 0; y < WF_HEIGHT; y++) {
      const db = this.wfDbBuffer[activeOffset + y];
      const idx = mapDbToLutIndex(db, this.wfMinDb) * 3;
      const p = y * 4;
      data[p] = lut[idx];
      data[p + 1] = lut[idx + 1];
      data[p + 2] = lut[idx + 2];
      data[p + 3] = 255;
    }

    this.wfCtx.putImageData(this.wfColImg, writeCol, 0);
    this.wfWriteCol = (writeCol + 1) % WF_WIDTH;
    this.wfHasData = true;
  }

  resetAnimBuffers() {
    this.smoothLive = null;
    this.smoothMax = null;
    this.peakCaps = null;
    this.smoothCutoffHz = null;
    this.smoothPeakL = -100;
    this.smoothPeakR = -100;
    this.smoothRmsL = -100;
    this.smoothRmsR = -100;
    this.heldPeakL = -100;
    this.heldPeakR = -100;
    this.smoothPhase = 0;
    this.hasPhase = false;
  }

  resetMaxHoldOnly() {
    if (this.fftAnalyserL) {
      this._initLocalModeBuffers(this.fftAnalyserL.frequencyBinCount);
    }
    this.totalFrames = 0;
    this.activeFrames = 0;
    this.overallMaxDb = -160;
    this.cutoffHz = null;
    this.isBrickwall = false;
    this.activeSeconds = 0;
    this.crestDb = null;
    this.phaseCorr = null;
    this.truePeakDbtp = -100;
    this.maxTruePeakDbtp = -140;
    this.momentaryLufs = null;
    this.shortTermLufs = null;
    this.maxShortTermLufs = null;
    this.integratedLufs = null;
    this.lraLu = null;
    this.plrDb = null;
    if (this.ebuTracker) this.ebuTracker.reset();
    if (this.drTracker) this.drTracker.reset();
    this.smoothMax = null;
    this.smoothCutoffHz = null;
  }

  resetAll() {
    this.resetMaxHoldOnly();
    this.resetAnimBuffers();
    this.clearWaterfall();
    this.updateTextUi();
  }

  ingestRemoteFrame(payload) {
    const hasExplicitReset =
      payload.resetSeq != null &&
      this.lastRemoteResetSeq != null &&
      payload.resetSeq !== this.lastRemoteResetSeq;
    const hasFallbackReset =
      payload.resetSeq == null &&
      payload.activeSeconds < this.lastRemoteActiveSec - 0.5;

    if (hasExplicitReset || hasFallbackReset) {
      this.resetAnimBuffers();
      this.clearWaterfall();
    }
    if (payload.resetSeq != null) this.lastRemoteResetSeq = payload.resetSeq;
    this.lastRemoteActiveSec = payload.activeSeconds || 0;
    this.remoteTarget = payload;
    this.lastRemoteTs = performance.now();
    if (payload.fftSize && payload.fftSize !== this.fftSize) {
      this.fftSize = sanitizeFftSize(payload.fftSize);
      if (this.wfFftSelect) this.wfFftSelect.value = String(this.fftSize);
      updateBottomStatusBar();
    }
    this.sampleRate = payload.sampleRate || 48000;
    this.activeSeconds = payload.activeSeconds || 0;
    this.cutoffHz = payload.cutoffHz ?? null;
    this.isBrickwall = Boolean(payload.isBrickwall);
    this.drmSilentWarning = Boolean(payload.drmSilentWarning);

    this.rawPeakL = payload.peakLDbfs ?? payload.peakDbfs ?? -100;
    this.rawPeakR = payload.peakRDbfs ?? payload.peakDbfs ?? -100;
    this.rawRmsL = payload.rmsLDbfs ?? payload.rmsDbfs ?? -100;
    this.rawRmsR = payload.rmsRDbfs ?? payload.rmsDbfs ?? -100;
    this.truePeakDbtp = payload.truePeakDbtp ?? Math.max(this.rawPeakL, this.rawPeakR);
    this.maxTruePeakDbtp = payload.maxTruePeakDbtp ?? this.truePeakDbtp;
    this.crestDb = payload.crestDb ?? null;
    this.phaseCorr = payload.phaseCorr ?? null;
    this.momentaryLufs = payload.momentaryLufs ?? null;
    this.shortTermLufs = payload.shortTermLufs ?? null;
    this.maxShortTermLufs = payload.maxShortTermLufs ?? null;
    this.integratedLufs = payload.integratedLufs ?? null;
    this.lraLu = payload.lraLu ?? null;
    this.plrDb = payload.plrDb ?? null;

    if (payload.liveBins) {
      this._accumulateWaterfallBins(payload.liveBins);
    }

    if (payload.tabId != null && payload.tabId !== this.linkedTabId) {
      this.linkedTabId = payload.tabId;
      this.updateHeaderTitle();
    }
  }

  _updateLocalStereoAndLoudness() {
    if (!this.analyserL || !this.analyserR || !this.timeDataL || !this.timeDataR) return;
    this.analyserL.getFloatTimeDomainData(this.timeDataL);
    this.analyserR.getFloatTimeDomainData(this.timeDataR);

    const n = this.timeDataL.length;
    let sumSqL = 0;
    let sumSqR = 0;
    let sumLR = 0;
    let peakL = 0;
    let peakR = 0;

    for (let i = 0; i < n; i++) {
      const l = this.timeDataL[i];
      const r = this.timeDataR[i];
      const al = l < 0 ? -l : l;
      const ar = r < 0 ? -r : r;
      if (al > peakL) peakL = al;
      if (ar > peakR) peakR = ar;
      sumSqL += l * l;
      sumSqR += r * r;
      sumLR += l * r;
    }

    const rmsL = Math.sqrt(sumSqL / n);
    const rmsR = Math.sqrt(sumSqR / n);
    const peakMono = Math.max(peakL, peakR);
    const rmsMono = Math.sqrt((sumSqL + sumSqR) / (2 * n));
    const tpAbs = Math.max(
      estimateTruePeakAbs(this.timeDataL),
      estimateTruePeakAbs(this.timeDataR)
    );

    this.rawPeakL = peakL > 1e-7 ? 20 * Math.log10(peakL) : -140;
    this.rawPeakR = peakR > 1e-7 ? 20 * Math.log10(peakR) : -140;
    this.rawRmsL = rmsL > 1e-7 ? 20 * Math.log10(rmsL) : -140;
    this.rawRmsR = rmsR > 1e-7 ? 20 * Math.log10(rmsR) : -140;
    this.truePeakDbtp = tpAbs > 1e-7 ? 20 * Math.log10(tpAbs) : -140;

    const peakDbfs = peakMono > 1e-7 ? 20 * Math.log10(peakMono) : -140;
    const rmsDbfs = rmsMono > 1e-7 ? 20 * Math.log10(rmsMono) : -140;

    const dr14 = this.drTracker.pushStats(sumSqL / n, sumSqR / n, peakL, peakR);
    if (dr14 !== null) this.crestDb = dr14;

    const denom = Math.sqrt(sumSqL * sumSqR);
    if (denom > 1e-9 && rmsDbfs > -62) {
      const corr = Math.max(-1, Math.min(1, sumLR / denom));
      this.phaseCorr =
        this.phaseCorr === null ? corr : this.phaseCorr + (corr - this.phaseCorr) * 0.22;
    }

    if (this.kAnalyserL && this.kAnalyserR && this.kTimeDataL && this.kTimeDataR) {
      this.kAnalyserL.getFloatTimeDomainData(this.kTimeDataL);
      this.kAnalyserR.getFloatTimeDomainData(this.kTimeDataR);
      const ebu = this.ebuTracker.pushFrame(this.kTimeDataL, this.kTimeDataR, this.truePeakDbtp);
      this.momentaryLufs = ebu.momentaryLufs;
      this.shortTermLufs = ebu.shortTermLufs;
      this.maxShortTermLufs = ebu.maxShortTermLufs;
      this.integratedLufs = ebu.integratedLufs;
      this.lraLu = ebu.lraLu;
      this.plrDb = ebu.plrDb;
      this.maxTruePeakDbtp = ebu.maxTruePeakDbtp;
    }
  }

  _readStereoFftMax() {
    this.fftAnalyserL.getFloatFrequencyData(this.freqDataL);
    this.fftAnalyserR.getFloatFrequencyData(this.freqDataR);
    const lr = this.freqDataByMode ? this.freqDataByMode.lr : this.freqData;
    for (let i = 0; i < lr.length; i++) {
      const l = this.freqDataL[i];
      const r = this.freqDataR[i];
      lr[i] = l > r ? l : r;
    }
    if (this.freqDataByMode) {
      if (this.fftAnalyserM) this.fftAnalyserM.getFloatFrequencyData(this.freqDataByMode.mid);
      if (this.fftAnalyserS) this.fftAnalyserS.getFloatFrequencyData(this.freqDataByMode.side);
    }
  }

  runAnalysisTick() {
    if (this.isFullScan) return;
    if (this.isRemote) {
      this._uiTickCounter += 1;
      if (this._uiTickCounter % LOCAL_CUTOFF_EVERY_N_TICKS === 0 || this._uiTickCounter <= 2) {
        this.updateTextUi();
      }
      return;
    }
    if (!this.fftAnalyserL || !this.fftAnalyserR || !this.freqData || !this.maxHold) return;

    this._readStereoFftMax();
    this._updateLocalStereoAndLoudness();
    this.totalFrames += 1;

    if (document.hidden) {
      this.pushWaterfallColumn(this.freqData);
    } else {
      this._accumulateWaterfallBins(this.freqData);
    }

    const lrFreq = this.freqDataByMode ? this.freqDataByMode.lr : this.freqData;
    const binHz = this.sampleRate / this.fftSize;
    const midStart = Math.min(lrFreq.length - 1, Math.floor(300 / binHz));
    const midEnd = Math.min(lrFreq.length - 1, Math.max(midStart, Math.floor(5000 / binHz)));

    let frameMidPeak = -160;
    for (let i = midStart; i <= midEnd; i++) {
      if (lrFreq[i] > frameMidPeak) frameMidPeak = lrFreq[i];
    }
    if (frameMidPeak > this.overallMaxDb) this.overallMaxDb = frameMidPeak;

    if (frameMidPeak > -64) {
      this.activeFrames += 1;
      for (const m of ["lr", "mid", "side"]) {
        const fArr = this.freqDataByMode[m];
        const maxH = this.maxHoldByMode[m];
        const avgA = this.avgAccumByMode[m];
        for (let i = 0; i < fArr.length; i++) {
          const raw = fArr[i];
          const val = raw > -140 ? raw : -140;
          if (val > maxH[i]) maxH[i] = val;
          avgA[i] += val;
        }
      }
    }

    this.activeSeconds = Number(((this.activeFrames * ANALYSIS_MS) / 1000).toFixed(1));
    const shouldRefresh =
      this.totalFrames % LOCAL_CUTOFF_EVERY_N_TICKS === 0 ||
      this.cutoffHz === null ||
      this.totalFrames <= 2;

    if (shouldRefresh) {
      if (this.avgSpec && this.avgAccum && this.activeFrames > 0) {
        const invFrames = 1 / this.activeFrames;
        for (let i = 0; i < this.avgSpec.length; i++) {
          this.avgSpec[i] = this.avgAccum[i] * invFrames;
        }
      }
      const { cutoffHz, isBrickwall } = detectCutoffHz(
        this.maxHold,
        this.sampleRate,
        this.fftSize,
        this.activeFrames > 0 ? this.avgSpec : null
      );
      this.cutoffHz = cutoffHz;
      this.isBrickwall = isBrickwall;
      this.drmSilentWarning =
        this.totalFrames * ANALYSIS_MS > 3000 &&
        this.activeFrames === 0 &&
        this.overallMaxDb < -95;
      this.updateTextUi();
    }
  }

  stepSmoothing(targetLive, targetMax, dt) {
    const n = targetLive.length;
    if (!this.smoothLive || !this.smoothMax || !this.peakCaps || this.smoothLive.length !== n || this.smoothMax.length !== n) {
      this.smoothLive = Float32Array.from(targetLive);
      this.smoothMax = Float32Array.from(targetMax);
      this.peakCaps = Float32Array.from(targetLive);
      return;
    }

    const attackAlpha = 1 - Math.exp(-ATTACK_SPEED * dt);
    const decayAlpha = 1 - Math.exp(-DECAY_SPEED * dt);
    const maxAlpha = 1 - Math.exp(-16 * dt);

    for (let i = 0; i < n; i++) {
      const tv = targetLive[i];
      const alpha = tv > this.smoothLive[i] ? attackAlpha : decayAlpha;
      this.smoothLive[i] += (tv - this.smoothLive[i]) * alpha;

      if (this.smoothLive[i] >= this.peakCaps[i]) {
        this.peakCaps[i] = this.smoothLive[i];
      } else {
        this.peakCaps[i] = Math.max(
          this.smoothLive[i],
          this.peakCaps[i] - PEAK_FALL_DB_PER_SEC * dt
        );
      }

      if (targetMax[i] > this.smoothMax[i]) {
        this.smoothMax[i] = targetMax[i];
      } else {
        this.smoothMax[i] += (targetMax[i] - this.smoothMax[i]) * maxAlpha;
      }
    }
  }

  renderFrame(dt) {
    if (this.isFullScan) return;

    const wfStepSec = 1 / WF_COLS_PER_SEC;
    let nyquist = this.sampleRate / 2;

    if (!this.isRemote && this.fftAnalyserL && this.fftAnalyserR && this.freqData && this.maxHold) {
      this._readStereoFftMax();
      this._accumulateWaterfallBins(this.freqData);

      this.wfAccumSec += dt;
      let steps = 0;
      while (this.wfAccumSec >= wfStepSec && steps < 3) {
        this.pushWaterfallColumn(this.wfPendingBins || this.freqData);
        this.wfAccumSec -= wfStepSec;
        steps += 1;
      }
      if (steps > 0) {
        this.wfPendingBins = null;
        this.wfPendingByMode = { lr: null, mid: null, side: null };
        if (steps === 3) this.wfAccumSec = 0;
      }

      if (this.spectrumScale === "log") {
        computeLog31ToArray(this.freqData, this.sampleRate, this.fftSize, this.scratchLogLive);
        computeLog31ToArray(this.maxHold, this.sampleRate, this.fftSize, this.scratchLogMax);
        this.stepSmoothing(this.scratchLogLive, this.scratchLogMax, dt);
      } else {
        downsampleToArray(this.freqData, DISPLAY_BINS, this.scratchLiveBins);
        downsampleToArray(this.maxHold, DISPLAY_BINS, this.scratchMaxBins);
        this.stepSmoothing(this.scratchLiveBins, this.scratchMaxBins, dt);
      }
    } else if (this.isRemote && this.remoteTarget?.liveBins && this.remoteTarget?.maxBins) {
      nyquist = this.remoteTarget.nyquist || 24000;

      this.wfAccumSec += dt;
      let steps = 0;
      while (this.wfAccumSec >= wfStepSec && steps < 3) {
        this.pushWaterfallColumn(this.wfPendingBins || this.remoteTarget.liveBins);
        this.wfAccumSec -= wfStepSec;
        steps += 1;
      }
      if (steps > 0) {
        this.wfPendingBins = null;
        if (steps === 3) this.wfAccumSec = 0;
      }

      const tLive =
        this.spectrumScale === "log" && this.remoteTarget.logLiveBins
          ? this.remoteTarget.logLiveBins
          : this.remoteTarget.liveBins;
      const tMax =
        this.spectrumScale === "log" && this.remoteTarget.logMaxBins
          ? this.remoteTarget.logMaxBins
          : this.remoteTarget.maxBins;
      this.stepSmoothing(tLive, tMax, dt);
    }

    const mAttack = 1 - Math.exp(-40 * dt);
    const mDecay = 1 - Math.exp(-14 * dt);
    this.smoothPeakL += (this.rawPeakL - this.smoothPeakL) * (this.rawPeakL > this.smoothPeakL ? mAttack : mDecay);
    this.smoothPeakR += (this.rawPeakR - this.smoothPeakR) * (this.rawPeakR > this.smoothPeakR ? mAttack : mDecay);
    this.smoothRmsL += (this.rawRmsL - this.smoothRmsL) * (this.rawRmsL > this.smoothRmsL ? mAttack : mDecay);
    this.smoothRmsR += (this.rawRmsR - this.smoothRmsR) * (this.rawRmsR > this.smoothRmsR ? mAttack : mDecay);

    this.heldPeakL =
      this.smoothPeakL >= this.heldPeakL ? this.smoothPeakL : Math.max(this.smoothPeakL, this.heldPeakL - 14 * dt);
    this.heldPeakR =
      this.smoothPeakR >= this.heldPeakR ? this.smoothPeakR : Math.max(this.smoothPeakR, this.heldPeakR - 14 * dt);

    if (this.phaseCorr != null) {
      this.hasPhase = true;
      this.smoothPhase += (this.phaseCorr - this.smoothPhase) * (1 - Math.exp(-18 * dt));
    }

    if (this.cutoffHz && this.activeSeconds >= 2) {
      this.smoothCutoffHz =
        this.smoothCutoffHz === null
          ? this.cutoffHz
          : this.smoothCutoffHz +
            (this.cutoffHz - this.smoothCutoffHz) * (1 - Math.exp(-14 * dt));
    } else {
      this.smoothCutoffHz = null;
    }

    this.drawBarsChart(nyquist);
    this.drawLevelMeter();
    this.drawWaterfallChart(nyquist);
  }

  drawBarsChart(nyquist) {
    const ctx = this.barCtx;
    const { w, h } = syncCanvasDpr(this.barCanvas, ctx, 540, 182);
    const padRight = 34;
    const padBottom = 18;
    const plotW = Math.max(10, w - padRight);
    const plotH = Math.max(10, h - padBottom);

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#181818";
    ctx.fillRect(0, 0, w, h);

    const dbToY = (db) => {
      const clamped = Math.max(MIN_DB, Math.min(MAX_DB, db));
      const norm = (clamped - MIN_DB) / (MAX_DB - MIN_DB);
      return plotH - norm * plotH;
    };

    const dbTicks = [-20, -40, -60, -80, -100];
    ctx.save();
    ctx.strokeStyle = "#292929";
    ctx.fillStyle = "#7a7a7a";
    ctx.lineWidth = 1;
    ctx.font = "10px Segoe UI, Tahoma, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";

    for (const db of dbTicks) {
      const y = Math.round(dbToY(db)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
      ctx.fillText(`${db}dB`, w - 3, y);
    }
    ctx.restore();

    ctx.strokeStyle = "#333333";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, plotH + 0.5);
    ctx.lineTo(plotW, plotH + 0.5);
    ctx.moveTo(plotW + 0.5, 0);
    ctx.lineTo(plotW + 0.5, plotH);
    ctx.stroke();

    const isLog = this.spectrumScale === "log";

    if (this.smoothLive && this.smoothMax) {
      const count = this.smoothLive.length;
      const slotW = plotW / count;
      const gap = isLog ? 1.8 : 1.2;

      if (!this._barGrad || this._barGradH !== plotH) {
        this._barGrad = ctx.createLinearGradient(0, 0, 0, plotH);
        this._barGrad.addColorStop(0, "#a8bccf");
        this._barGrad.addColorStop(0.6, "#889db2");
        this._barGrad.addColorStop(1, "#6b7e91");
        this._barGradH = plotH;
      }

      ctx.fillStyle = this._barGrad;
      for (let i = 0; i < count; i++) {
        const y = dbToY(this.smoothLive[i]);
        const barH = plotH - y;
        if (barH > 0.5) {
          ctx.fillRect(i * slotW, y, Math.max(1.2, slotW - gap), barH);
        }
      }

      if (this.peakCaps) {
        ctx.fillStyle = "#e6eef5";
        for (let i = 0; i < count; i++) {
          if (this.peakCaps[i] > MIN_DB + 2) {
            const cy = Math.floor(dbToY(this.peakCaps[i]));
            ctx.fillRect(i * slotW, cy - 1.5, Math.max(1.2, slotW - gap), 1.5);
          }
        }
      }

      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const x = i * slotW + (slotW - gap) / 2;
        const y = dbToY(this.smoothMax[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = "#d96b88";
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    if (isLog) {
      const n = LOG_31_LABELS.length;
      const slotW = plotW / n;
      ctx.fillStyle = "#7a7a7a";
      ctx.font = "9.5px Segoe UI, Tahoma, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      for (let i = 0; i < n; i++) {
        const lbl = LOG_31_LABELS[i];
        if (!lbl) continue;
        const cx = i * slotW + slotW / 2;
        ctx.fillText(lbl, cx, h - 4);
      }
    } else {
      const markers = [
        { hz: 8000, label: "8k", color: "rgba(135, 135, 135, 0.45)" },
        { hz: 12000, label: "12k", color: "rgba(135, 135, 135, 0.45)" },
        { hz: 16000, label: "16k", color: "rgba(214, 147, 45, 0.78)" },
        { hz: 20000, label: "20k", color: "rgba(61, 163, 93, 0.78)" },
        { hz: 22050, label: "22k", color: "rgba(176, 118, 214, 0.72)" },
        { hz: 32000, label: "32k", color: "rgba(135, 135, 135, 0.45)" },
        { hz: 40000, label: "40k", color: "rgba(176, 118, 214, 0.65)" },
      ];

      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.font = "10.5px Segoe UI, Tahoma, sans-serif";
      ctx.textAlign = "left";
      for (const m of markers) {
        if (m.hz >= nyquist - 400) continue;
        const x = Math.round((m.hz / nyquist) * plotW) + 0.5;
        ctx.strokeStyle = m.color;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, plotH);
        ctx.stroke();
        ctx.fillStyle = m.color;
        ctx.fillText(m.label, x - 9, h - 4);
      }
      ctx.restore();

      ctx.fillStyle = "#7a7a7a";
      ctx.font = "10.5px Segoe UI, Tahoma, sans-serif";
      ctx.textAlign = "left";
      ctx.fillText("0k", 3, h - 4);
      ctx.fillText(`${(nyquist / 1000).toFixed(0)}k`, plotW - 22, h - 4);

      if (this.smoothCutoffHz) {
        const cx = Math.round((Math.min(this.smoothCutoffHz, nyquist) / nyquist) * plotW) + 0.5;
        ctx.strokeStyle = "#3399ff";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(cx, 0);
        ctx.lineTo(cx, plotH);
        ctx.stroke();
      }
    }
  }

  drawLevelMeter() {
    const ctx = this.meterCtx;
    const { w, h } = syncCanvasDpr(this.meterCanvas, ctx, 540, 38);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#161616";
    ctx.fillRect(0, 0, w, h);

    const labelPadRight = 212;
    const chLabelW = 14;
    const barX = chLabelW + 5;
    const barW = Math.max(60, w - labelPadRight - barX - 8);

    const dbToX = (db) => {
      const clamped = Math.max(-60, Math.min(0, db));
      return barX + ((clamped + 60) / 60) * barW;
    };

    const drawChannelBar = (label, y, barH, peakDb, rmsDb, heldDb) => {
      ctx.font = "bold 9px Segoe UI, Tahoma, sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#8a8a8a";
      ctx.fillText(label, 5, y + barH / 2 + 0.5);

      ctx.fillStyle = "#101010";
      ctx.fillRect(barX, y, barW, barH);
      ctx.strokeStyle = "#2c2c2c";
      ctx.strokeRect(barX + 0.5, y + 0.5, barW - 1, barH - 1);

      if (peakDb > -60) {
        const px = dbToX(peakDb);
        ctx.fillStyle = "rgba(82, 148, 207, 0.34)";
        ctx.fillRect(barX + 1, y + 1, Math.max(0, px - barX - 1), barH - 2);
      }
      if (rmsDb > -60) {
        const rx = dbToX(rmsDb);
        ctx.fillStyle = rmsDb > -6 ? "#d6932d" : "#5294cf";
        ctx.fillRect(barX + 1, y + 1, Math.max(0, rx - barX - 1), barH - 2);
      }
      if (heldDb > -60) {
        const hx = Math.round(dbToX(heldDb));
        ctx.fillStyle = heldDb > -0.3 ? "#cf4646" : "#e6eef5";
        ctx.fillRect(hx - 1, y + 1, 2, barH - 2);
      }
    };

    drawChannelBar("L", 4, 8, this.smoothPeakL, this.smoothRmsL, this.heldPeakL);
    drawChannelBar("R", 14, 8, this.smoothPeakR, this.smoothRmsR, this.heldPeakR);

    // Phase Correlation bar (-1 to +1)
    const phY = 26;
    const phH = 8;
    ctx.font = "bold 9px Segoe UI, Tahoma, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#8a8a8a";
    ctx.fillText("Φ", 5, phY + phH / 2 + 0.5);

    ctx.fillStyle = "#101010";
    ctx.fillRect(barX, phY, barW, phH);
    ctx.strokeStyle = "#2c2c2c";
    ctx.strokeRect(barX + 0.5, phY + 0.5, barW - 1, phH - 1);

    const midX = barX + barW / 2;
    ctx.strokeStyle = "#3a3a3a";
    ctx.beginPath();
    ctx.moveTo(Math.round(midX) + 0.5, phY + 1);
    ctx.lineTo(Math.round(midX) + 0.5, phY + phH - 1);
    ctx.stroke();

    if (this.hasPhase) {
      const clampedPh = Math.max(-1, Math.min(1, this.smoothPhase));
      const phX = midX + clampedPh * (barW / 2 - 2);
      const phColor = clampedPh < 0 ? "#cf4646" : clampedPh < 0.3 ? "#d6932d" : "#3da35d";

      ctx.fillStyle = phColor;
      if (clampedPh >= 0) {
        ctx.fillRect(midX, phY + 2, Math.max(1, phX - midX), phH - 4);
      } else {
        ctx.fillRect(phX, phY + 2, Math.max(1, midX - phX), phH - 4);
      }
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(Math.round(phX) - 1, phY + 1, 2, phH - 2);
    }

    // Right-side 2-line broadcast readout
    const tpStr = this.truePeakDbtp > -90 ? `${this.truePeakDbtp.toFixed(1)}` : "-∞";
    const drStr = this.crestDb != null ? `${this.crestDb.toFixed(1)}` : "—";
    const momVal = this.momentaryLufs ?? this.integratedLufs;
    const momTag = this.isFullScan ? "MaxM" : "M";
    const momStr = momVal != null ? `${momTag} ${momVal.toFixed(1)} LUFS` : "M —";
    const phStr = this.hasPhase
      ? `${this.smoothPhase >= 0 ? "+" : ""}${this.smoothPhase.toFixed(2)}`
      : "—";

    ctx.font = "10px Segoe UI, Tahoma, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillStyle = this.truePeakDbtp > -0.2 ? "#f29696" : "#b8b8b8";
    ctx.fillText(`TP ${tpStr} dBTP | DR ${drStr} dB`, w - 6, 11);
    ctx.fillStyle = "#96c7f2";
    ctx.fillText(`${momStr} | Φ ${phStr}`, w - 6, 27);
  }

  _getWaterfallLayout(w, h) {
    const padLeft = 32;
    const padRight = 40;
    const padTop = 6;
    const padBottom = 17;
    const plotW = Math.max(10, w - padLeft - padRight);
    const plotH = Math.max(10, h - padTop - padBottom);
    return { padLeft, padRight, padTop, padBottom, plotW, plotH };
  }

  drawWaterfallChart(nyquist) {
    const ctx = this.wfViewCtx;
    const { w, h } = syncCanvasDpr(this.wfViewCanvas, ctx, 540, 243);
    const { padLeft, padTop, plotW, plotH } = this._getWaterfallLayout(w, h);
    const isFull = this.isFullScan && this.fullScanData;
    const totalSec = isFull ? this.fullScanData.duration : WF_WIDTH / WF_COLS_PER_SEC;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#181818";
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.imageSmoothingEnabled = false;
    if (this.wfWriteCol === 0) {
      ctx.drawImage(this.wfCanvas, 0, 0, WF_WIDTH, WF_HEIGHT, padLeft, padTop, plotW, plotH);
    } else {
      const leftCols = WF_WIDTH - this.wfWriteCol;
      const leftPx = Math.round((leftCols / WF_WIDTH) * plotW);
      const rightPx = plotW - leftPx;
      if (leftPx > 0) {
        ctx.drawImage(
          this.wfCanvas,
          this.wfWriteCol,
          0,
          leftCols,
          WF_HEIGHT,
          padLeft,
          padTop,
          leftPx,
          plotH
        );
      }
      if (rightPx > 0) {
        ctx.drawImage(
          this.wfCanvas,
          0,
          0,
          this.wfWriteCol,
          WF_HEIGHT,
          padLeft + leftPx,
          padTop,
          rightPx,
          plotH
        );
      }
    }
    ctx.restore();

    ctx.strokeStyle = "#333333";
    ctx.lineWidth = 1;
    ctx.strokeRect(padLeft + 0.5, padTop + 0.5, plotW - 1, plotH - 1);

    // Bottom Time Axis ticks & subtle vertical grid
    ctx.save();
    ctx.font = "9.5px Segoe UI, Tahoma, sans-serif";
    ctx.textBaseline = "alphabetic";
    if (isFull && totalSec > 0) {
      const tickCount = 6;
      for (let i = 0; i <= tickCount; i++) {
        const frac = i / tickCount;
        const x = Math.round(padLeft + frac * plotW) + 0.5;
        const sec = frac * totalSec;

        if (i > 0 && i < tickCount && this.wfHasData) {
          ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
          ctx.beginPath();
          ctx.moveTo(x, padTop + 1);
          ctx.lineTo(x, padTop + plotH - 1);
          ctx.stroke();
        }

        ctx.strokeStyle = "#555555";
        ctx.beginPath();
        ctx.moveTo(x, padTop + plotH);
        ctx.lineTo(x, padTop + plotH + 3);
        ctx.stroke();

        ctx.fillStyle = "#7a7a7a";
        ctx.textAlign = i === 0 ? "left" : i === tickCount ? "right" : "center";
        ctx.fillText(formatDuration(sec), x, h - 3);
      }
    } else {
      const stepSec = 3;
      for (let s = 0; s <= Math.floor(totalSec); s += stepSec) {
        const x = Math.round(padLeft + plotW - (s / totalSec) * plotW) + 0.5;
        if (x < padLeft + 10) continue;

        if (s > 0 && this.wfHasData) {
          ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
          ctx.beginPath();
          ctx.moveTo(x, padTop + 1);
          ctx.lineTo(x, padTop + plotH - 1);
          ctx.stroke();
        }

        ctx.strokeStyle = "#555555";
        ctx.beginPath();
        ctx.moveTo(x, padTop + plotH);
        ctx.lineTo(x, padTop + plotH + 3);
        ctx.stroke();

        ctx.fillStyle = "#7a7a7a";
        ctx.textAlign = s === 0 ? "right" : "center";
        const lbl = s === 0 ? "0s" : `-${s}s`;
        ctx.fillText(lbl, s === 0 ? padLeft + plotW : x, h - 3);
      }
    }
    ctx.restore();

    const yMarkers = [
      { hz: 4000, label: "4k", color: "rgba(160, 160, 160, 0.25)", text: "#7a7a7a" },
      { hz: 8000, label: "8k", color: "rgba(160, 160, 160, 0.3)", text: "#969696" },
      { hz: 12000, label: "12k", color: "rgba(160, 160, 160, 0.3)", text: "#969696" },
      { hz: 16000, label: "16k", color: "rgba(214, 147, 45, 0.65)", text: "#d6932d" },
      { hz: 20000, label: "20k", color: "rgba(61, 163, 93, 0.72)", text: "#5cc47b" },
      { hz: 22050, label: "22k", color: "rgba(176, 118, 214, 0.58)", text: "#c494e6" },
      { hz: 32000, label: "32k", color: "rgba(160, 160, 160, 0.28)", text: "#969696" },
      { hz: 40000, label: "40k", color: "rgba(176, 118, 214, 0.58)", text: "#c494e6" },
    ];

    ctx.save();
    ctx.font = "10px Segoe UI, Tahoma, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";

    ctx.fillStyle = "#7a7a7a";
    ctx.fillText("0k", padLeft - 5, padTop + plotH - 3);
    ctx.fillText(`${(nyquist / 1000).toFixed(0)}k`, padLeft - 5, padTop + 4);

    ctx.setLineDash([3, 3]);
    for (const m of yMarkers) {
      if (m.hz >= nyquist - 400) continue;
      const y = Math.round(padTop + (1 - m.hz / nyquist) * plotH) + 0.5;
      ctx.strokeStyle = m.color;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      ctx.stroke();

      ctx.fillStyle = m.text;
      ctx.fillText(m.label, padLeft - 5, y);
    }
    ctx.restore();

    if (this.smoothCutoffHz && this.wfHasData) {
      const cy =
        Math.round(padTop + (1 - Math.min(this.smoothCutoffHz, nyquist) / nyquist) * plotH) +
        0.5;
      ctx.save();
      ctx.strokeStyle = "#3399ff";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, cy);
      ctx.lineTo(padLeft + plotW, cy);
      ctx.stroke();

      const tag = `Cutoff ~${(this.smoothCutoffHz / 1000).toFixed(1)}k`;
      ctx.font = "bold 10px Segoe UI, Tahoma, sans-serif";
      const tw = ctx.measureText(tag).width + 8;
      const tx = padLeft + plotW - tw - 5;
      const ty = Math.max(padTop + 4, cy - 17);
      ctx.fillStyle = "rgba(24, 24, 24, 0.9)";
      ctx.fillRect(tx, ty, tw, 15);
      ctx.strokeStyle = "#3399ff";
      ctx.lineWidth = 1;
      ctx.strokeRect(tx, ty, tw, 15);
      ctx.fillStyle = "#8cc6ff";
      ctx.fillText(tag, tx + 4, ty + 11);
      ctx.restore();
    }

    const paletteObj = WF_PALETTES[this.wfPaletteName] || WF_PALETTES.inferno;
    const legendX = padLeft + plotW + 8;
    const legendW = 8;
    const legendKey = `${this.wfPaletteName}:${padTop}:${plotH}`;
    if (!this._legendGrad || this._legendKey !== legendKey) {
      this._legendGrad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
      for (const [stop, color] of paletteObj.legend) {
        this._legendGrad.addColorStop(stop, color);
      }
      this._legendKey = legendKey;
    }

    ctx.fillStyle = this._legendGrad;
    ctx.fillRect(legendX, padTop, legendW, plotH);
    ctx.strokeStyle = "#363636";
    ctx.strokeRect(legendX + 0.5, padTop + 0.5, legendW - 1, plotH - 1);

    const midDb = Math.round((WF_MAX_DB + this.wfMinDb) / 2);
    ctx.fillStyle = "#7a7a7a";
    ctx.font = "9.5px Segoe UI, Tahoma, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(`${WF_MAX_DB}`, legendX + legendW + 3, padTop + 5);
    ctx.fillText(`${midDb}`, legendX + legendW + 3, padTop + plotH / 2);
    ctx.fillText(`${this.wfMinDb}`, legendX + legendW + 3, padTop + plotH - 4);

    if (this.wfHover.active) {
      const hx = Math.round(padLeft + this.wfHover.normX * plotW) + 0.5;
      const hy = Math.round(padTop + this.wfHover.normY * plotH) + 0.5;

      ctx.save();
      ctx.setLineDash([2, 2]);
      ctx.strokeStyle = "rgba(235, 245, 255, 0.7)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, padTop + plotH);
      ctx.moveTo(padLeft, hy);
      ctx.lineTo(padLeft + plotW, hy);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = "#ffffff";
      ctx.fillRect(hx - 1.5, hy - 1.5, 3, 3);

      const freqHz = (1 - this.wfHover.normY) * nyquist;
      const freqStr =
        freqHz >= 1000 ? `${(freqHz / 1000).toFixed(2)} kHz` : `${Math.round(freqHz)} Hz`;

      let timeStr = "";
      if (isFull) {
        timeStr = formatDurationPrecise(this.wfHover.normX * totalSec);
      } else {
        const timeAgo = (1 - this.wfHover.normX) * totalSec;
        timeStr = timeAgo < 0.05 ? "0.0s" : `-${timeAgo.toFixed(1)}s`;
      }

      const visCol = Math.max(0, Math.min(WF_WIDTH - 1, Math.floor(this.wfHover.normX * WF_WIDTH)));
      const col = (this.wfWriteCol + visCol) % WF_WIDTH;
      const row = Math.max(0, Math.min(WF_HEIGHT - 1, Math.floor(this.wfHover.normY * WF_HEIGHT)));
      const dbVal = this.wfDbBuffer[col * WF_HEIGHT + row];
      const dbStr = this.wfHasData && dbVal > -135 ? `${dbVal.toFixed(1)} dB` : "-∞ dB";

      const hudText = `${freqStr} | ${dbStr} | ${timeStr}`;
      ctx.font = "bold 10px Segoe UI, Tahoma, sans-serif";
      const boxW = ctx.measureText(hudText).width + 10;
      const boxH = 17;

      let bx = hx + 8;
      if (bx + boxW > padLeft + plotW - 2) bx = hx - boxW - 8;
      bx = Math.max(padLeft + 2, bx);

      let by = hy - boxH - 6;
      if (by < padTop + 2) by = hy + 8;
      by = Math.min(padTop + plotH - boxH - 2, by);

      ctx.fillStyle = "rgba(18, 18, 18, 0.92)";
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeStyle = "#5294cf";
      ctx.lineWidth = 1;
      ctx.strokeRect(bx + 0.5, by + 0.5, boxW - 1, boxH - 1);

      ctx.fillStyle = "#e6eef5";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(hudText, bx + 5, by + boxH / 2 + 0.5);
      ctx.restore();
    }
  }

  updateTextUi() {
    this.cutoffEl.textContent = this.cutoffHz
      ? `~${(this.cutoffHz / 1000).toFixed(1)} kHz`
      : this.channelMode === "side" && (this.isFullScan || this.activeSeconds >= 4.5)
      ? "No Side"
      : "Measuring...";
    this.sampleTimeEl.textContent =
      this.isFullScan && this.fullScanData
        ? `${formatDuration(this.fullScanData.duration)} (${this.fullScanData.scanMs}ms)`
        : `${this.activeSeconds.toFixed(1)}s`;
    this.srEl.textContent = `${(this.sampleRate / 1000).toFixed(1)} kHz`;

    // Update EBU R128 4-cell readout strip
    if (this.ebuIntEl) {
      this.ebuStLblEl.textContent = this.isFullScan ? "MaxS" : "S";
      this.ebuIntEl.textContent =
        this.integratedLufs != null ? `${this.integratedLufs.toFixed(1)}` : "—";
      const stVal = this.isFullScan
        ? (this.maxShortTermLufs ?? this.shortTermLufs)
        : this.shortTermLufs;
      this.ebuStEl.textContent = stVal != null ? `${stVal.toFixed(1)}` : "—";
      this.ebuLraEl.textContent = this.lraLu != null ? `${this.lraLu.toFixed(1)} LU` : "—";
      this.ebuPlrEl.textContent = this.plrDb != null ? `${this.plrDb.toFixed(1)} dB` : "—";
    }

    const linkedTab = this.getLinkedTab();
    const fs = this.fullScanData;
    const layer1Codec =
      (fs?.codecVerified && fs.codec) ||
      (this.isDroppedFile ? fs?.codec : linkedTab?.telemetry?.codec || fs?.codec) ||
      "";
    const reportedKbps = (this.isDroppedFile ? fs?.avgKbps : linkedTab?.telemetry?.avgKbps || fs?.avgKbps) || 0;
    const declBits = fs?.nativeBitDepth || linkedTab?.telemetry?.nativeBitDepth || 0;
    const effBits = fs?.effectiveBitDepth || linkedTab?.telemetry?.effectiveBitDepth || 0;
    const isZeroPadded = Boolean(fs?.isZeroPadded || linkedTab?.telemetry?.isZeroPadded);

    const vendorStr = fs?.nativeVendor || linkedTab?.telemetry?.nativeVendor || "";
    const shortEnc = vendorStr ? ` • ${AA.shortenVendor(vendorStr)}` : "";
    if (this.isDroppedFile && fs) {
      const ratePart = reportedKbps > 0 ? ` ${reportedKbps} kbps` : "";
      const bitLbl = formatBitDepthLabel(declBits, effBits, isZeroPadded);
      const bitsPart = bitLbl ? ` (${bitLbl})` : "";
      this.bitrateRefEl.innerHTML = `File: <strong>${esc(layer1Codec.toUpperCase())}${ratePart}${bitsPart}</strong>`;
      this.bitrateRefEl.title = vendorStr ? `Encoder: ${vendorStr}` : "";
    } else if (linkedTab?.telemetry) {
      const ratePart = reportedKbps > 0 ? ` ${reportedKbps} kbps` : " LIVE";
      const bitLbl = formatBitDepthLabel(declBits, effBits, isZeroPadded);
      const bitsPart = bitLbl ? ` (${bitLbl})` : "";
      this.bitrateRefEl.innerHTML = `Layer 1: <strong>${esc(layer1Codec.toUpperCase())}${ratePart}${bitsPart}</strong>`;
      this.bitrateRefEl.title = vendorStr ? `Encoder: ${vendorStr}` : "";
    } else if (linkedTab) {
      this.bitrateRefEl.innerHTML = `Layer 1: <strong>Unmeasured</strong>`;
      this.bitrateRefEl.title = "";
    } else {
      this.bitrateRefEl.innerHTML = `Layer 1: <strong>Unlinked</strong>`;
      this.bitrateRefEl.title = "";
    }
    if (vendorStr && this.srEl) {
      this.srEl.title = `Encoder: ${vendorStr}${shortEnc ? "" : ""}`;
    }

    const box = this.verdictEl;
    if (this.drmSilentWarning) {
      box.className = "verdict warn";
      box.textContent =
        "No audio signal detected — tab is muted, 'Share tab audio' is unchecked, or content is DRM-protected.";
      return;
    }

    if (!this.isFullScan && (this.activeSeconds < 4.5 || !this.cutoffHz)) {
      box.className = "verdict";
      box.textContent = `Accumulating Max-Hold peaks (${this.activeSeconds.toFixed(1)}s / ~5s) — waiting for transients...`;
      return;
    }

    const khz = this.cutoffHz ? (this.cutoffHz / 1000).toFixed(1) : "—";
    const modeTag = this.channelMode !== "lr" ? `[${this.channelMode.toUpperCase()}] ` : "";
    const drPart = this.crestDb != null ? `DR ${this.crestDb.toFixed(1)} dB` : "DR —";
    const lufsVal = this.integratedLufs ?? this.momentaryLufs;
    const lufsPart = lufsVal != null ? ` | ${lufsVal.toFixed(1)} LUFS` : "";
    const lraPart = this.lraLu != null ? ` | LRA ${this.lraLu.toFixed(1)} LU` : "";
    const plrPart = this.plrDb != null ? ` | PLR ${this.plrDb.toFixed(1)} dB` : "";
    const tpVal = this.maxTruePeakDbtp > -90 ? this.maxTruePeakDbtp : this.truePeakDbtp;
    const tpPart = tpVal > -90 ? ` | TP ${tpVal.toFixed(1)} dBTP` : "";
    const bitPart = isZeroPadded && effBits
      ? ` | ⚠ Zero-Pad ${effBits}→${declBits}-bit`
      : effBits > 0 && declBits > 0
      ? ` | ${effBits}/${declBits}-bit`
      : "";

    const layer1Lossy =
      isKnownLossyCodec(layer1Codec) ||
      (reportedKbps > 0 && reportedKbps < 500 && !isKnownLosslessCodec(layer1Codec));
    const layer1Lossless =
      isKnownLosslessCodec(layer1Codec) || reportedKbps >= 500;
    if (this.channelMode === "side" && !this.cutoffHz) {
      box.className = "verdict";
      box.textContent = `[SIDE] Mono / No stereo difference signal | ${drPart}${lufsPart}${lraPart}${plrPart}${tpPart}${bitPart}`;
      return;
    }

    const spectralLossless =
      this.cutoffHz >= 21300 || (this.cutoffHz >= 20800 && !this.isBrickwall);

    if (isZeroPadded) {
      box.className = "verdict warn";
    } else if (!layer1Lossy && spectralLossless) {
      box.className = "verdict good";
    } else if (this.cutoffHz >= 19000) {
      if (layer1Lossless && this.cutoffHz < 20500) {
        box.className = "verdict warn";
      } else {
        box.className = "verdict ok";
      }
    } else if (this.cutoffHz >= 17000) {
      box.className = layer1Lossless ? "verdict fake" : "verdict warn";
    } else {
      box.className = "verdict fake";
    }
    box.textContent = `${modeTag}~${khz} kHz | ${drPart}${lufsPart}${lraPart}${plrPart}${tpPart}${bitPart}`;
  }

  destroy() {
    if (canvasResizeObserver) {
      if (this.barCanvas) {
        this.barCanvas._probeRef = null;
        canvasResizeObserver.unobserve(this.barCanvas);
      }
      if (this.meterCanvas) {
        this.meterCanvas._probeRef = null;
        canvasResizeObserver.unobserve(this.meterCanvas);
      }
      if (this.wfViewCanvas) {
        this.wfViewCanvas._probeRef = null;
        canvasResizeObserver.unobserve(this.wfViewCanvas);
      }
    }
    if (this.wfViewCanvas) {
      this.wfViewCanvas.removeEventListener("mousemove", this._onWfMouseMove);
      this.wfViewCanvas.removeEventListener("mouseleave", this._onWfMouseLeave);
    }
    for (const node of this.audioNodes) {
      try {
        node.disconnect();
      } catch {
        // Ignore
      }
    }
    this.audioNodes = [];
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.fftAnalyserL = null;
    this.fftAnalyserR = null;
    this.analyserL = null;
    this.analyserR = null;
    this.kAnalyserL = null;
    this.kAnalyserR = null;
    this.droppedFile = null;
    if (this.el && this.el.parentNode) {
      this.el.remove();
    }
  }
}


// ---------- Compare A/B Overlay Studio ----------

const compareState = {
  active: false,
  idA: null,
  idB: null,
  scale: "lin",
  channelMode: "lr",
  hover: { active: false, normX: 0, normY: 0 },
};

let abPanelEl = null;
let abCanvas = null;
let abCtx = null;
let abSelectA = null;
let abSelectB = null;
let abTableBody = null;
let abSubTitleEl = null;
let abLastTableSync = 0;

function injectV12Styles() {
  if (document.getElementById("abp-v12-styles")) return;
  const style = document.createElement("style");
  style.id = "abp-v12-styles";
  style.textContent = `
    .js-probe-cmp.is-slot-a {
      background: rgba(51, 153, 255, 0.2) !important;
      border-color: #3399ff !important;
      color: #8cc6ff !important;
      font-weight: 700;
    }
    .js-probe-cmp.is-slot-b {
      background: rgba(245, 158, 11, 0.2) !important;
      border-color: #f59e0b !important;
      color: #fcd34d !important;
      font-weight: 700;
    }
    .ab-panel {
      background: #1d1d1d;
      border: 1px solid #383838;
      border-radius: 6px;
      margin-bottom: 12px;
      overflow: hidden;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
    }
    .ab-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      background: #242424;
      border-bottom: 1px solid #333333;
    }
    .ab-head-left {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .ab-badge {
      background: linear-gradient(90deg, rgba(51,153,255,0.25), rgba(245,158,11,0.25));
      border: 1px solid #4c4c4c;
      color: #f0f4f8;
      font-size: 10.5px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 4px;
      letter-spacing: 0.4px;
    }
    .ab-slot-box {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      color: #cfcfcf;
    }
    .ab-dot-a {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: #3399ff;
      display: inline-block;
    }
    .ab-dot-b {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: #f59e0b;
      display: inline-block;
    }
    .ab-select {
      background: #161616;
      color: #e4e4e4;
      border: 1px solid #3c3c3c;
      border-radius: 4px;
      padding: 3px 7px;
      font-size: 11px;
      max-width: 230px;
    }
    .ab-body {
      display: grid;
      grid-template-columns: minmax(0, 1.35fr) minmax(320px, 1fr);
      gap: 10px;
      padding: 10px 12px;
    }
    @media (max-width: 960px) {
      .ab-body { grid-template-columns: 1fr; }
    }
    .ab-chart-pane {
      background: #161616;
      border: 1px solid #2d2d2d;
      border-radius: 5px;
      padding: 7px 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .ab-canvas {
      width: 100%;
      height: 224px;
      display: block;
      border-radius: 3px;
      cursor: crosshair;
    }
    .ab-table-pane {
      background: #161616;
      border: 1px solid #2d2d2d;
      border-radius: 5px;
      padding: 7px 9px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .ab-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 11px;
    }
    .ab-table th {
      text-align: left;
      color: #888888;
      font-weight: 600;
      padding: 4px 6px;
      border-bottom: 1px solid #2c2c2c;
    }
    .ab-table td {
      padding: 5px 6px;
      border-bottom: 1px solid #222222;
      color: #dcdcdc;
      font-variant-numeric: tabular-nums;
    }
    .ab-table tr:last-child td { border-bottom: none; }
    .ab-val-a { color: #7cc0ff; font-weight: 600; }
    .ab-val-b { color: #fcd34d; font-weight: 600; }
    .ab-delta-pos { color: #4ade80; font-weight: 600; }
    .ab-delta-neg { color: #fb923c; font-weight: 600; }
    .ab-delta-neu { color: #9ca3af; }
  `;
  document.head.appendChild(style);
}

function isProbeInCompare(probeId) {
  return compareState.active && (compareState.idA === probeId || compareState.idB === probeId);
}

function syncProbeCompareButtons() {
  for (const probe of probes.values()) {
    if (!probe.cmpBtn) continue;
    const isA = compareState.active && compareState.idA === probe.id;
    const isB = compareState.active && compareState.idB === probe.id;
    probe.cmpBtn.classList.toggle("is-slot-a", isA);
    probe.cmpBtn.classList.toggle("is-slot-b", isB);
    probe.cmpBtn.textContent = isA ? "A (Compare)" : isB ? "B (Compare)" : "Compare A/B";
  }
}

function ensureComparePanelDom() {
  if (abPanelEl) return;
  injectV12Styles();
  const stack = document.getElementById("probesStack");
  if (!stack || !stack.parentNode) return;

  const panel = document.createElement("div");
  panel.id = "abComparePanel";
  panel.className = "ab-panel hidden";
  panel.innerHTML = `
    <div class="ab-head">
      <div class="ab-head-left">
        <span class="ab-badge">COMPARE A / B</span>
        <label class="ab-slot-box"><span class="ab-dot-a"></span><strong>A:</strong>
          <select class="ab-select" id="abSelectA"></select>
        </label>
        <button class="btn-ghost btn-sm" id="abSwapBtn" title="Swap Track A and Track B">Swap A ↔ B</button>
        <label class="ab-slot-box"><span class="ab-dot-b"></span><strong>B:</strong>
          <select class="ab-select" id="abSelectB"></select>
        </label>
      </div>
      <div class="probe-controls">
        <div class="seg-group" title="Compare Channel Matrix">
          <button class="seg-btn active" data-ab-ch="lr">L/R</button>
          <button class="seg-btn" data-ab-ch="mid">MID</button>
          <button class="seg-btn" data-ab-ch="side">SIDE</button>
        </div>
        <div class="seg-group" title="Compare Frequency Scale">
          <button class="seg-btn active" data-ab-scale="lin">LIN</button>
          <button class="seg-btn" data-ab-scale="log">LOG</button>
        </div>
        <button class="btn-ghost btn-sm" id="abCopyBtn" title="Copy A/B comparison report">Copy A/B</button>
        <button class="btn-danger btn-sm" id="abCloseBtn">Close</button>
      </div>
    </div>
    <div class="ab-body">
      <div class="ab-chart-pane">
        <div class="chart-pane-head">
          <span id="abChartTitle">A/B Overlaid Max-Hold Spectrum (Hz-Aligned)</span>
          <span style="font-size:10.5px;color:#9a9a9a;">
            <span style="color:#4da6ff;">■ Track A</span> &nbsp; <span style="color:#fbbf24;">■ Track B</span>
          </span>
        </div>
        <canvas class="ab-canvas" id="abCanvas" width="680" height="224"></canvas>
      </div>
      <div class="ab-table-pane">
        <table class="ab-table">
          <thead>
            <tr>
              <th>Metric</th>
              <th style="color:#7cc0ff;">Track A</th>
              <th style="color:#fcd34d;">Track B</th>
              <th>Δ (B − A)</th>
            </tr>
          </thead>
          <tbody id="abTableBody"></tbody>
        </table>
      </div>
    </div>
  `;

  stack.parentNode.insertBefore(panel, stack);
  abPanelEl = panel;
  abCanvas = panel.querySelector("#abCanvas");
  abCtx = abCanvas.getContext("2d", { alpha: false });
  abSelectA = panel.querySelector("#abSelectA");
  abSelectB = panel.querySelector("#abSelectB");
  abTableBody = panel.querySelector("#abTableBody");
  abSubTitleEl = panel.querySelector("#abChartTitle");

  if (canvasResizeObserver) {
    canvasResizeObserver.observe(abCanvas);
  }

  abSelectA.addEventListener("change", () => {
    compareState.idA = abSelectA.value || null;
    syncProbeCompareButtons();
    renderComparePanel(true);
  });
  abSelectB.addEventListener("change", () => {
    compareState.idB = abSelectB.value || null;
    syncProbeCompareButtons();
    renderComparePanel(true);
  });

  panel.querySelector("#abSwapBtn").addEventListener("click", () => {
    const tmp = compareState.idA;
    compareState.idA = compareState.idB;
    compareState.idB = tmp;
    syncCompareSelectors();
    syncProbeCompareButtons();
    renderComparePanel(true);
  });

  panel.querySelector("#abCloseBtn").addEventListener("click", () => {
    compareState.active = false;
    panel.classList.add("hidden");
    syncProbeCompareButtons();
  });

  panel.querySelector("#abCopyBtn").addEventListener("click", async (e) => {
    const snapA = getProbeCompareSnapshot(compareState.idA);
    const snapB = getProbeCompareSnapshot(compareState.idB);
    if (!snapA && !snapB) return;
    const fmt = (s) =>
      s
        ? `${s.title} [${s.formatStr} | Cutoff ${s.cutoffHz ? `~${(s.cutoffHz / 1000).toFixed(1)}kHz` : "—"} | DR ${s.drDb != null ? `${s.drDb.toFixed(1)}dB` : "—"} | I ${s.lufs != null ? `${s.lufs.toFixed(1)}LUFS` : "—"} | LRA ${s.lra != null ? `${s.lra.toFixed(1)}LU` : "—"} | TP ${s.tp > -90 ? `${s.tp.toFixed(1)}dBTP` : "—"}]`
        : "None";
    const report = `A/B Comparison (${compareState.channelMode.toUpperCase()}):
A: ${fmt(snapA)}
B: ${fmt(snapB)}`;
    try {
      await navigator.clipboard.writeText(report);
      const btn = e.currentTarget;
      const prev = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1400);
    } catch {
      // Ignore clipboard denial
    }
  });

  panel.addEventListener("click", (e) => {
    const scBtn = e.target.closest("button[data-ab-scale]");
    if (scBtn) {
      compareState.scale = scBtn.dataset.abScale === "log" ? "log" : "lin";
      for (const b of panel.querySelectorAll("button[data-ab-scale]")) {
        b.classList.toggle("active", b.dataset.abScale === compareState.scale);
      }
      renderComparePanel(true);
      return;
    }
    const chBtn = e.target.closest("button[data-ab-ch]");
    if (chBtn) {
      compareState.channelMode = AA.sanitizeChannelMode(chBtn.dataset.abCh);
      for (const b of panel.querySelectorAll("button[data-ab-ch]")) {
        b.classList.toggle("active", b.dataset.abCh === compareState.channelMode);
      }
      for (const id of [compareState.idA, compareState.idB]) {
        const p = id ? probes.get(id) : null;
        if (p && p.channelMode !== compareState.channelMode) {
          p.setChannelMode(compareState.channelMode, false);
        }
      }
      renderComparePanel(true);
    }
  });

  abCanvas.addEventListener("mousemove", (e) => {
    const rect = abCanvas.getBoundingClientRect();
    const padRight = 36;
    const padBottom = 18;
    const plotW = Math.max(10, rect.width - padRight);
    const plotH = Math.max(10, rect.height - padBottom);
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    if (mx >= 0 && mx <= plotW && my >= 0 && my <= plotH) {
      compareState.hover.active = true;
      compareState.hover.normX = Math.max(0, Math.min(1, mx / plotW));
      compareState.hover.normY = Math.max(0, Math.min(1, my / plotH));
    } else {
      compareState.hover.active = false;
    }
    renderComparePanel(false);
  });

  abCanvas.addEventListener("mouseleave", () => {
    compareState.hover.active = false;
    renderComparePanel(false);
  });
}

function syncCompareSelectors() {
  if (!abSelectA || !abSelectB) return;
  const ids = Array.from(probes.keys());
  if (compareState.idA && !probes.has(compareState.idA)) compareState.idA = null;
  if (compareState.idB && !probes.has(compareState.idB)) compareState.idB = null;

  if (compareState.active && ids.length >= 1) {
    if (!compareState.idA) {
      compareState.idA = ids.find((id) => id !== compareState.idB) || ids[0];
    }
    if (!compareState.idB && ids.length >= 2) {
      compareState.idB = ids.find((id) => id !== compareState.idA) || null;
    }
  }

  const buildOpts = (selectedId) => {
    const opts = [`<option value="">-- Select track --</option>`];
    for (const [id, p] of probes.entries()) {
      const tag = p.isFullScan ? "[FULL]" : p.isRemote ? "[POPUP]" : `[#${p.seq}]`;
      const lbl = `${tag} ${p.nameEl?.textContent || p.rawLabel}`;
      const shortLbl = lbl.length > 42 ? `${lbl.slice(0, 42)}…` : lbl;
      opts.push(`<option value="${esc(id)}" ${id === selectedId ? "selected" : ""}>${esc(shortLbl)}</option>`);
    }
    return opts.join("");
  };

  abSelectA.innerHTML = buildOpts(compareState.idA);
  abSelectB.innerHTML = buildOpts(compareState.idB);
}

function openCompareStudio(preferredId = null) {
  ensureComparePanelDom();
  if (!abPanelEl) return;
  const ids = Array.from(probes.keys());
  compareState.active = true;

  if (preferredId && probes.has(preferredId)) {
    compareState.idA = preferredId;
    compareState.idB = ids.find((id) => id !== preferredId) || null;
  } else {
    if (!compareState.idA || !probes.has(compareState.idA)) compareState.idA = ids[0] || null;
    if (!compareState.idB || !probes.has(compareState.idB) || compareState.idB === compareState.idA) {
      compareState.idB = ids.find((id) => id !== compareState.idA) || null;
    }
  }

  const firstProbe = compareState.idA ? probes.get(compareState.idA) : null;
  if (firstProbe) {
    compareState.channelMode = firstProbe.channelMode || "lr";
    compareState.scale = firstProbe.spectrumScale || "lin";
    for (const b of abPanelEl.querySelectorAll("button[data-ab-ch]")) {
      b.classList.toggle("active", b.dataset.abCh === compareState.channelMode);
    }
    for (const b of abPanelEl.querySelectorAll("button[data-ab-scale]")) {
      b.classList.toggle("active", b.dataset.abScale === compareState.scale);
    }
  }

  abPanelEl.classList.remove("hidden");
  syncCompareSelectors();
  syncProbeCompareButtons();
  renderComparePanel(true);
}

function toggleProbeInCompare(probeId) {
  if (!compareState.active) {
    openCompareStudio(probeId);
    return;
  }
  if (compareState.idA === probeId) {
    compareState.idA = compareState.idB;
    compareState.idB = null;
  } else if (compareState.idB === probeId) {
    compareState.idB = null;
  } else if (!compareState.idA) {
    compareState.idA = probeId;
  } else {
    compareState.idB = probeId;
  }

  if (!compareState.idA && !compareState.idB) {
    compareState.active = false;
    if (abPanelEl) abPanelEl.classList.add("hidden");
    syncProbeCompareButtons();
    return;
  }

  syncCompareSelectors();
  syncProbeCompareButtons();
  renderComparePanel(true);
}

function getProbeCompareSnapshot(probeId) {
  if (!probeId) return null;
  const p = probes.get(probeId);
  if (!p) return null;

  const isLog = compareState.scale === "log";
  const mode = compareState.channelMode;
  const nyquist = (p.sampleRate || 48000) / 2;
  let liveBins = null;
  let maxBins = null;
  let cutoffHz = p.cutoffHz;

  if (p.isFullScan && p.fullScanData) {
    const mData = p.fullScanData.modes?.[mode] || p.fullScanData;
    liveBins = isLog ? mData.logLiveBins : mData.liveBins;
    maxBins = isLog ? mData.logMaxBins : mData.maxBins;
    cutoffHz = mData.cutoffHz ?? null;
  } else {
    liveBins = p.smoothLive;
    maxBins = p.smoothMax;
  }

  const linkedTab = p.getLinkedTab();
  const fs = p.fullScanData;
  const codec = (fs?.codecVerified && fs.codec) || (p.isDroppedFile ? fs?.codec : linkedTab?.telemetry?.codec || fs?.codec) || "AUDIO";
  const kbps = (p.isDroppedFile ? fs?.avgKbps : linkedTab?.telemetry?.avgKbps || fs?.avgKbps) || 0;
  const declBits = fs?.nativeBitDepth || linkedTab?.telemetry?.nativeBitDepth || 0;
  const effBits = fs?.effectiveBitDepth || linkedTab?.telemetry?.effectiveBitDepth || 0;
  const isPad = Boolean(fs?.isZeroPadded || linkedTab?.telemetry?.isZeroPadded);
  const bitLbl = formatBitDepthLabel(declBits, effBits, isPad);
  const srLbl = `${(p.sampleRate / 1000).toFixed(1)}k`;
  const formatStr = [codec.toUpperCase(), bitLbl, srLbl, kbps > 0 ? `${kbps}k` : ""].filter(Boolean).join(" ");

  return {
    id: p.id,
    title: p.nameEl?.textContent || p.rawLabel,
    nyquist,
    liveBins,
    maxBins,
    cutoffHz,
    drDb: p.crestDb,
    lufs: p.integratedLufs ?? p.momentaryLufs,
    lra: p.lraLu,
    plr: p.plrDb,
    tp: p.maxTruePeakDbtp > -90 ? p.maxTruePeakDbtp : p.truePeakDbtp,
    phase: p.phaseCorr,
    formatStr,
  };
}

function sampleSpectrumAtFreq(bins, nyquist, freqHz, isLog) {
  if (!bins || !bins.length) return -140;
  if (isLog) {
    if (freqHz < 18 || freqHz > 22500) return -140;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < ISO_31_BANDS.length; i++) {
      const d = Math.abs(Math.log2(freqHz / ISO_31_BANDS[i]));
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bins[bestIdx] ?? -140;
  }
  if (freqHz < 0 || freqHz > nyquist) return -140;
  const pos = (freqHz / nyquist) * (bins.length - 1);
  const i0 = Math.max(0, Math.min(bins.length - 1, Math.floor(pos)));
  const i1 = Math.max(0, Math.min(bins.length - 1, i0 + 1));
  const frac = pos - i0;
  return bins[i0] * (1 - frac) + bins[i1] * frac;
}

function renderComparePanel(forceTable = false) {
  if (!compareState.active || !abPanelEl || !abCtx) return;

  const snapA = getProbeCompareSnapshot(compareState.idA);
  const snapB = getProbeCompareSnapshot(compareState.idB);
  const isLog = compareState.scale === "log";

  const { w, h } = syncCanvasDpr(abCanvas, abCtx, 680, 224);
  const padRight = 36;
  const padBottom = 18;
  const plotW = Math.max(10, w - padRight);
  const plotH = Math.max(10, h - padBottom);

  abCtx.clearRect(0, 0, w, h);
  abCtx.fillStyle = "#141414";
  abCtx.fillRect(0, 0, w, h);

  const dbToY = (db) => {
    const clamped = Math.max(MIN_DB, Math.min(MAX_DB, db));
    return plotH - ((clamped - MIN_DB) / (MAX_DB - MIN_DB)) * plotH;
  };

  // Horizontal dB grid
  abCtx.save();
  abCtx.strokeStyle = "#262626";
  abCtx.fillStyle = "#7a7a7a";
  abCtx.lineWidth = 1;
  abCtx.font = "10px Segoe UI, Tahoma, sans-serif";
  abCtx.textAlign = "right";
  abCtx.textBaseline = "middle";
  for (const db of [-20, -40, -60, -80, -100]) {
    const y = Math.round(dbToY(db)) + 0.5;
    abCtx.beginPath();
    abCtx.moveTo(0, y);
    abCtx.lineTo(plotW, y);
    abCtx.stroke();
    abCtx.fillText(`${db}dB`, w - 3, y);
  }
  abCtx.restore();

  const maxNyquist = Math.max(snapA?.nyquist || 24000, snapB?.nyquist || 24000);

  if (isLog) {
    const n = LOG_31_LABELS.length;
    const slotW = plotW / n;
    abCtx.fillStyle = "#7a7a7a";
    abCtx.font = "9.5px Segoe UI, Tahoma, sans-serif";
    abCtx.textAlign = "center";
    abCtx.textBaseline = "alphabetic";
    for (let i = 0; i < n; i++) {
      const lbl = LOG_31_LABELS[i];
      if (lbl) abCtx.fillText(lbl, i * slotW + slotW / 2, h - 4);
    }
  } else {
    const markers = [
      { hz: 8000, label: "8k", color: "rgba(135,135,135,0.4)" },
      { hz: 12000, label: "12k", color: "rgba(135,135,135,0.4)" },
      { hz: 16000, label: "16k", color: "rgba(214,147,45,0.72)" },
      { hz: 20000, label: "20k", color: "rgba(61,163,93,0.72)" },
      { hz: 22050, label: "22k", color: "rgba(176,118,214,0.68)" },
      { hz: 32000, label: "32k", color: "rgba(135,135,135,0.4)" },
      { hz: 40000, label: "40k", color: "rgba(176,118,214,0.62)" },
    ];
    abCtx.save();
    abCtx.setLineDash([3, 3]);
    abCtx.font = "10px Segoe UI, Tahoma, sans-serif";
    abCtx.textAlign = "left";
    for (const m of markers) {
      if (m.hz >= maxNyquist - 400) continue;
      const x = Math.round((m.hz / maxNyquist) * plotW) + 0.5;
      abCtx.strokeStyle = m.color;
      abCtx.beginPath();
      abCtx.moveTo(x, 0);
      abCtx.lineTo(x, plotH);
      abCtx.stroke();
      abCtx.fillStyle = m.color;
      abCtx.fillText(m.label, x - 9, h - 4);
    }
    abCtx.restore();
    abCtx.fillStyle = "#7a7a7a";
    abCtx.font = "10px Segoe UI, Tahoma, sans-serif";
    abCtx.textAlign = "left";
    abCtx.fillText("0k", 3, h - 4);
    abCtx.fillText(`${(maxNyquist / 1000).toFixed(0)}k`, plotW - 22, h - 4);
  }

  const drawTrackTrace = (snap, strokeColor, fillColor, cutoffColor) => {
    if (!snap || !snap.maxBins || !snap.maxBins.length) return;
    const bins = snap.maxBins;
    const n = bins.length;
    const spanX = isLog ? plotW : (snap.nyquist / maxNyquist) * plotW;

    abCtx.save();
    abCtx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = isLog ? ((i + 0.5) / n) * spanX : (i / Math.max(1, n - 1)) * spanX;
      const y = dbToY(bins[i]);
      if (i === 0) abCtx.moveTo(x, y);
      else abCtx.lineTo(x, y);
    }
    abCtx.strokeStyle = strokeColor;
    abCtx.lineWidth = 1.8;
    abCtx.stroke();

    abCtx.lineTo(spanX, plotH);
    abCtx.lineTo(0, plotH);
    abCtx.closePath();
    abCtx.fillStyle = fillColor;
    abCtx.fill();

    if (!isLog && snap.cutoffHz) {
      const cx = Math.round((Math.min(snap.cutoffHz, maxNyquist) / maxNyquist) * plotW) + 0.5;
      abCtx.setLineDash([4, 3]);
      abCtx.strokeStyle = cutoffColor;
      abCtx.lineWidth = 1.4;
      abCtx.beginPath();
      abCtx.moveTo(cx, 0);
      abCtx.lineTo(cx, plotH);
      abCtx.stroke();
    }
    abCtx.restore();
  };

  drawTrackTrace(snapA, "#4da6ff", "rgba(51, 153, 255, 0.14)", "#3399ff");
  drawTrackTrace(snapB, "#fbbf24", "rgba(245, 158, 11, 0.13)", "#f59e0b");

  // Axis border
  abCtx.strokeStyle = "#333333";
  abCtx.lineWidth = 1;
  abCtx.beginPath();
  abCtx.moveTo(0, plotH + 0.5);
  abCtx.lineTo(plotW, plotH + 0.5);
  abCtx.moveTo(plotW + 0.5, 0);
  abCtx.lineTo(plotW + 0.5, plotH);
  abCtx.stroke();

  // Interactive Crosshair HUD (Freq, Track A dB, Track B dB, Delta B-A)
  if (compareState.hover.active) {
    const hx = Math.round(compareState.hover.normX * plotW) + 0.5;
    const hy = Math.round(compareState.hover.normY * plotH) + 0.5;

    let freqHz = 0;
    if (isLog) {
      const idx = Math.min(
        ISO_31_BANDS.length - 1,
        Math.max(0, Math.floor(compareState.hover.normX * ISO_31_BANDS.length))
      );
      freqHz = ISO_31_BANDS[idx];
    } else {
      freqHz = compareState.hover.normX * maxNyquist;
    }

    const dbA = snapA ? sampleSpectrumAtFreq(snapA.maxBins, snapA.nyquist, freqHz, isLog) : -140;
    const dbB = snapB ? sampleSpectrumAtFreq(snapB.maxBins, snapB.nyquist, freqHz, isLog) : -140;
    const strF = freqHz >= 1000 ? `${(freqHz / 1000).toFixed(2)} kHz` : `${Math.round(freqHz)} Hz`;
    const strA = dbA > -135 ? `${dbA.toFixed(1)} dB` : "-∞";
    const strB = dbB > -135 ? `${dbB.toFixed(1)} dB` : "-∞";
    const strD =
      dbA > -135 && dbB > -135
        ? `${dbB - dbA >= 0 ? "+" : ""}${(dbB - dbA).toFixed(1)} dB`
        : "—";

    abCtx.save();
    abCtx.setLineDash([2, 2]);
    abCtx.strokeStyle = "rgba(235, 245, 255, 0.65)";
    abCtx.beginPath();
    abCtx.moveTo(hx, 0);
    abCtx.lineTo(hx, plotH);
    abCtx.moveTo(0, hy);
    abCtx.lineTo(plotW, hy);
    abCtx.stroke();
    abCtx.setLineDash([]);

    const hud = `${strF} | A: ${strA} | B: ${strB} | Δ(B−A): ${strD}`;
    abCtx.font = "bold 10px Segoe UI, Tahoma, sans-serif";
    const boxW = abCtx.measureText(hud).width + 12;
    const boxH = 18;
    const bx = Math.max(4, Math.min(plotW - boxW - 4, hx + 8 > plotW - boxW ? hx - boxW - 8 : hx + 8));
    const by = Math.max(4, Math.min(plotH - boxH - 4, hy - boxH - 6 < 4 ? hy + 8 : hy - boxH - 6));
    abCtx.fillStyle = "rgba(16, 16, 16, 0.94)";
    abCtx.fillRect(bx, by, boxW, boxH);
    abCtx.strokeStyle = "#5294cf";
    abCtx.strokeRect(bx + 0.5, by + 0.5, boxW - 1, boxH - 1);
    abCtx.fillStyle = "#eef4fa";
    abCtx.textAlign = "left";
    abCtx.textBaseline = "middle";
    abCtx.fillText(hud, bx + 6, by + boxH / 2 + 0.5);
    abCtx.restore();
  }

  const now = performance.now();
  if (forceTable || now - abLastTableSync >= 180) {
    abLastTableSync = now;
    if (abSubTitleEl) {
      abSubTitleEl.textContent = `A/B Overlaid Max-Hold Spectrum (${compareState.channelMode.toUpperCase()} · ${compareState.scale.toUpperCase()})`;
    }
    const fmtDelta = (a, b, unit, digits = 1, higherIsBetter = null) => {
      if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) {
        return `<span class="ab-delta-neu">—</span>`;
      }
      const d = b - a;
      if (Math.abs(d) < Math.pow(10, -digits) * 0.5) {
        return `<span class="ab-delta-neu">0.0${unit}</span>`;
      }
      const sign = d > 0 ? "+" : "";
      const cls =
        higherIsBetter === null
          ? "ab-delta-neu"
          : (d > 0) === higherIsBetter
          ? "ab-delta-pos"
          : "ab-delta-neg";
      return `<span class="${cls}">${sign}${d.toFixed(digits)}${unit}</span>`;
    };

    const rows = [
      [
        "Format",
        snapA?.formatStr || "—",
        snapB?.formatStr || "—",
        `<span class="ab-delta-neu">—</span>`,
      ],
      [
        "Cutoff",
        snapA?.cutoffHz ? `~${(snapA.cutoffHz / 1000).toFixed(1)} kHz` : "—",
        snapB?.cutoffHz ? `~${(snapB.cutoffHz / 1000).toFixed(1)} kHz` : "—",
        fmtDelta(
          snapA?.cutoffHz ? snapA.cutoffHz / 1000 : null,
          snapB?.cutoffHz ? snapB.cutoffHz / 1000 : null,
          " kHz",
          1,
          true
        ),
      ],
      [
        "DR14",
        snapA?.drDb != null ? `${snapA.drDb.toFixed(1)} dB` : "—",
        snapB?.drDb != null ? `${snapB.drDb.toFixed(1)} dB` : "—",
        fmtDelta(snapA?.drDb, snapB?.drDb, " dB", 1, true),
      ],
      [
        "Integrated (I)",
        snapA?.lufs != null ? `${snapA.lufs.toFixed(1)} LUFS` : "—",
        snapB?.lufs != null ? `${snapB.lufs.toFixed(1)} LUFS` : "—",
        fmtDelta(snapA?.lufs, snapB?.lufs, " LU", 1, null),
      ],
      [
        "LRA / PLR",
        snapA?.lra != null ? `${snapA.lra.toFixed(1)} LU / ${snapA.plr?.toFixed(1) ?? "—"} dB` : "—",
        snapB?.lra != null ? `${snapB.lra.toFixed(1)} LU / ${snapB.plr?.toFixed(1) ?? "—"} dB` : "—",
        fmtDelta(snapA?.plr, snapB?.plr, " dB", 1, true),
      ],
      [
        "True Peak",
        snapA && snapA.tp > -90 ? `${snapA.tp.toFixed(1)} dBTP` : "—",
        snapB && snapB.tp > -90 ? `${snapB.tp.toFixed(1)} dBTP` : "—",
        fmtDelta(
          snapA && snapA.tp > -90 ? snapA.tp : null,
          snapB && snapB.tp > -90 ? snapB.tp : null,
          " dB",
          1,
          false
        ),
      ],
      [
        "Phase (Φ)",
        snapA?.phase != null ? `${snapA.phase >= 0 ? "+" : ""}${snapA.phase.toFixed(2)}` : "—",
        snapB?.phase != null ? `${snapB.phase >= 0 ? "+" : ""}${snapB.phase.toFixed(2)}` : "—",
        fmtDelta(snapA?.phase, snapB?.phase, "", 2, null),
      ],
    ];

    abTableBody.innerHTML = rows
      .map(
        ([label, va, vb, vd]) =>
          `<tr><td>${label}</td><td class="ab-val-a">${esc(va)}</td><td class="ab-val-b">${esc(vb)}</td><td>${vd}</td></tr>`
      )
      .join("");
  }
}

// ---------- Unified Loop Orchestration ----------

function updateProbesLayoutState() {
  const count = probes.size;
  document.getElementById("statProbes").textContent = count;
  document.getElementById("probesEmpty").classList.toggle("hidden", count > 0);
  document.getElementById("btnStopAllFft").classList.toggle("hidden", count === 0);
  const topCmpBtn = document.getElementById("btnCompareTop");
  if (topCmpBtn) topCmpBtn.classList.toggle("hidden", count < 2);
  if (compareState.active) {
    if (count === 0) {
      compareState.active = false;
      if (abPanelEl) abPanelEl.classList.add("hidden");
    } else {
      syncCompareSelectors();
      renderComparePanel(true);
    }
  }
  syncProbeCompareButtons();
  updateBottomStatusBar();
}

function hasLiveProbes() {
  for (const probe of probes.values()) {
    if (!probe.isFullScan) return true;
  }
  return false;
}

function startUnifiedLoops() {
  if (!hasLiveProbes()) return;

  if (!analysisTimer) {
    analysisTimer = setInterval(() => {
      const now = performance.now();
      for (const [id, probe] of probes.entries()) {
        if (probe.isFullScan) continue;
        if (probe.isRemote && probe.lastRemoteTs && now - probe.lastRemoteTs > 1800) {
          removeProbe(id);
          continue;
        }
        probe.runAnalysisTick();
      }
    }, ANALYSIS_MS);
  }

  if (!rafId) {
    lastRenderTs = 0;
    rafId = requestAnimationFrame(unifiedRenderLoop);
  }
}

function stopUnifiedLoopsIfEmpty() {
  if (hasLiveProbes()) return;

  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (analysisTimer) {
    clearInterval(analysisTimer);
    analysisTimer = null;
  }
  if (sharedAudioCtx) {
    sharedAudioCtx.close().catch(() => {});
    sharedAudioCtx = null;
  }
  updateBottomStatusBar();
}

function unifiedRenderLoop(now) {
  if (!hasLiveProbes()) {
    rafId = null;
    return;
  }

  const dt = lastRenderTs ? Math.min((now - lastRenderTs) / 1000, 0.1) : 1 / 60;
  lastRenderTs = now;

  for (const probe of probes.values()) {
    if (!probe.isFullScan) {
      probe.renderFrame(dt);
    }
  }

  if (compareState.active) {
    renderComparePanel(false);
  }

  rafId = requestAnimationFrame(unifiedRenderLoop);
}

function removeProbe(probeId) {
  const probe = probes.get(probeId);
  if (!probe) return;
  probe.destroy();
  probes.delete(probeId);
  updateProbesLayoutState();
  stopUnifiedLoopsIfEmpty();
  renderTabs(cachedTabs);
}

function stopAllProbes() {
  for (const probe of probes.values()) {
    if (probe.isRemote) {
      chrome.runtime.sendMessage({ target: "background", type: "STOP_FFT" });
    }
    probe.destroy();
  }
  probes.clear();
  updateProbesLayoutState();
  stopUnifiedLoopsIfEmpty();
  renderTabs(cachedTabs);
}

function pickDefaultLinkTabId() {
  if (pendingLinkTabId != null) {
    const id = pendingLinkTabId;
    pendingLinkTabId = null;
    return id;
  }
  const usedIds = new Set();
  for (const p of probes.values()) {
    if (p.linkedTabId != null) usedIds.add(p.linkedTabId);
  }
  const candidates = cachedTabs.filter((t) => t.audible && !usedIds.has(t.tabId));
  return candidates.length === 1 ? candidates[0].tabId : null;
}

async function addTabForFft(preLinkTabId = null) {
  pendingLinkTabId = preLinkTabId;

  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: 1, height: 1, frameRate: 1 },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        suppressLocalAudioPlayback: false,
      },
      preferCurrentTab: false,
      selfBrowserSurface: "exclude",
    });

    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) {
      stream.getTracks().forEach((t) => t.stop());
      pendingLinkTabId = null;
      alert("Selected source has no audio track — choose a tab under 'Chrome Tab' and enable 'Share tab audio'.");
      return;
    }

    if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
      sharedAudioCtx = new AudioContext();
    }
    if (sharedAudioCtx.state === "suspended") {
      await sharedAudioCtx.resume();
    }

    const initialFftSize = sanitizeFftSize(userPrefs.fftSize);
    const sourceNode = sharedAudioCtx.createMediaStreamSource(stream);

    // Explicit 2-channel upmix bus so Mono streams feed both L & R channels cleanly
    const stereoBus = sharedAudioCtx.createGain();
    stereoBus.channelCount = 2;
    stereoBus.channelCountMode = "explicit";
    stereoBus.channelInterpretation = "speakers";
    sourceNode.connect(stereoBus);

    // Scale time-domain window for Hi-Res sample rates (96 kHz -> 8192 = 85.3 ms > 50 ms tick)
    const timeFftSize = sharedAudioCtx.sampleRate > 50000 ? 8192 : TIME_FFT_SIZE;

    // True Stereo L/R split for BOTH FFT spectrum (no anti-phase cancellation) and time-domain meters
    const splitter = sharedAudioCtx.createChannelSplitter(2);
    const fftAnalyserL = sharedAudioCtx.createAnalyser();
    const fftAnalyserR = sharedAudioCtx.createAnalyser();
    fftAnalyserL.fftSize = initialFftSize;
    fftAnalyserR.fftSize = initialFftSize;
    fftAnalyserL.smoothingTimeConstant = 0.0;
    fftAnalyserR.smoothingTimeConstant = 0.0;

    // Mid = 0.5*(L+R) & Side = 0.5*(L-R) real-time matrix buses
    const midBus = sharedAudioCtx.createGain();
    midBus.gain.value = 0.5;
    const sideBus = sharedAudioCtx.createGain();
    sideBus.gain.value = 0.5;
    const sideInvertR = sharedAudioCtx.createGain();
    sideInvertR.gain.value = -1.0;

    const fftAnalyserM = sharedAudioCtx.createAnalyser();
    const fftAnalyserS = sharedAudioCtx.createAnalyser();
    fftAnalyserM.fftSize = initialFftSize;
    fftAnalyserS.fftSize = initialFftSize;
    fftAnalyserM.smoothingTimeConstant = 0.0;
    fftAnalyserS.smoothingTimeConstant = 0.0;

    const analyserL = sharedAudioCtx.createAnalyser();
    const analyserR = sharedAudioCtx.createAnalyser();
    analyserL.fftSize = timeFftSize;
    analyserR.fftSize = timeFftSize;
    stereoBus.connect(splitter);
    splitter.connect(fftAnalyserL, 0);
    splitter.connect(fftAnalyserR, 1);
    splitter.connect(analyserL, 0);
    splitter.connect(analyserR, 1);

    splitter.connect(midBus, 0);
    splitter.connect(midBus, 1);
    midBus.connect(fftAnalyserM);

    splitter.connect(sideBus, 0);
    splitter.connect(sideInvertR, 1);
    sideInvertR.connect(sideBus);
    sideBus.connect(fftAnalyserS);

    // Exact ITU-R BS.1770-4 / EBU R128 K-Weighting chain (IIRFilterNode matching Full Scan)
    const kChain = AA.createKWeightingNodes(sharedAudioCtx);

    const kSplitter = sharedAudioCtx.createChannelSplitter(2);
    const kAnalyserL = sharedAudioCtx.createAnalyser();
    const kAnalyserR = sharedAudioCtx.createAnalyser();
    kAnalyserL.fftSize = timeFftSize;
    kAnalyserR.fftSize = timeFftSize;

    stereoBus.connect(kChain.input);
    kChain.output.connect(kSplitter);
    kSplitter.connect(kAnalyserL, 0);
    kSplitter.connect(kAnalyserR, 1);

    const seq = nextProbeSeq++;
    const probeId = `local_${seq}`;
    const linkedTabId = pickDefaultLinkTabId();

    const probe = new SpectralProbe({
      id: probeId,
      seq,
      isRemote: false,
      rawLabel: audioTracks[0].label || "Tab audio",
      linkedTabId,
      stream,
      audioNodes: [
        sourceNode,
        stereoBus,
        splitter,
        midBus,
        sideBus,
        sideInvertR,
        fftAnalyserL,
        fftAnalyserR,
        fftAnalyserM,
        fftAnalyserS,
        analyserL,
        analyserR,
        ...kChain.nodes,
        kSplitter,
        kAnalyserL,
        kAnalyserR,
      ],
      fftAnalyserL,
      fftAnalyserR,
      fftAnalyserM,
      fftAnalyserS,
      analyserL,
      analyserR,
      kAnalyserL,
      kAnalyserR,
      fftSize: initialFftSize,
      timeFftSize,
      sampleRate: sharedAudioCtx.sampleRate,
    });

    probes.set(probeId, probe);
    document.getElementById("probesStack").appendChild(probe.el);
    updateProbesLayoutState();

    audioTracks[0].addEventListener("ended", () => {
      removeProbe(probeId);
    });

    probe.runAnalysisTick();
    startUnifiedLoops();
    renderTabs(cachedTabs);

    probe.el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (err) {
    pendingLinkTabId = null;
    if (err?.name !== "AbortError" && err?.name !== "NotAllowedError") {
      alert(`Failed to capture tab audio: ${err?.message || err}`);
    }
  }
}

async function runFullTrackScanForTab(tabId, btnEl, requestedFftSize = userPrefs.fftSize) {
  const tab = cachedTabs.find((t) => t.tabId === tabId);
  if (!tab) return;
  const fileUrl =
    tab.telemetry?.srcUrl && tab.telemetry.srcUrl.startsWith("file://")
      ? tab.telemetry.srcUrl
      : tab.url && tab.url.startsWith("file://")
      ? tab.url
      : "";
  if (!fileUrl) return;

  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Scanning...";
  }

  try {
    const resp = await chrome.runtime.sendMessage({
      target: "background",
      type: "SCAN_FULL_TRACK",
      tabId,
      url: fileUrl,
      nativeSampleRate: tab.telemetry?.nativeSampleRate || 0,
      fftSize: sanitizeFftSize(requestedFftSize),
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || "Full-track scan failed");
    }

    const probeId = `fullscan_${tabId}`;
    let probe = probes.get(probeId);
    if (!probe) {
      probe = new SpectralProbe({
        id: probeId,
        isFullScan: true,
        linkedTabId: tabId,
        rawLabel: tab.title,
        fftSize: resp.fftSize || requestedFftSize,
        sampleRate: resp.sampleRate || 48000,
        fullScanData: resp,
      });
      probes.set(probeId, probe);
      document.getElementById("probesStack").prepend(probe.el);
      updateProbesLayoutState();
    } else {
      probe.applyFullScanData(resp);
    }

    probe.el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (err) {
    alert(`Full scan failed: ${err?.message || err}`);
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = "Scan Full";
    }
  }
}

async function rescanDroppedProbe(probe, fftSize) {
  if (!probe || !probe.droppedFile) return;
  probe.verdictEl.className = "verdict";
  probe.verdictEl.textContent = `Rescanning "${probe.rawLabel}" (0% — Reading file)...`;
  try {
    const arrayBuffer = await probe.droppedFile.arrayBuffer();
    const resp = await AA.analyzeAudioArrayBuffer(arrayBuffer, {
      fileName: probe.droppedFile.name,
      fftSize,
      onProgress: (pct, stage) => {
        probe.verdictEl.textContent = `Rescanning "${probe.rawLabel}" (${pct}% — ${stage})...`;
      },
    });
    if (!resp?.ok) throw new Error(resp?.error || "Offline rescan failed");
    probe.applyFullScanData(resp);
  } catch (err) {
    probe.verdictEl.className = "verdict fake";
    probe.verdictEl.textContent = `Rescan failed: ${err?.message || err}`;
  }
}

async function analyzeDroppedFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f && f.size > 0);
  if (!files.length) return;

  for (const file of files) {
    const seq = nextProbeSeq++;
    const probeId = `drop_${seq}`;
    const cleanTitle = file.name.replace(/\.[^.]+$/, "");
    const targetFft = sanitizeFftSize(userPrefs.fftSize);

    // Mount probe card immediately so Web Worker progress streams live without UI freeze
    const probe = new SpectralProbe({
      id: probeId,
      seq,
      isFullScan: true,
      isDroppedFile: true,
      droppedFile: file,
      rawLabel: cleanTitle,
      fftSize: targetFft,
      sampleRate: 48000,
    });
    probe.verdictEl.className = "verdict";
    probe.verdictEl.textContent = `Analyzing "${file.name}" (0% — Reading file)...`;

    probes.set(probeId, probe);
    document.getElementById("probesStack").prepend(probe.el);
    updateProbesLayoutState();
    probe.el.scrollIntoView({ behavior: "smooth", block: "nearest" });

    try {
      const arrayBuffer = await file.arrayBuffer();
      const resp = await AA.analyzeAudioArrayBuffer(arrayBuffer, {
        fileName: file.name,
        fftSize: targetFft,
        onProgress: (pct, stage) => {
          if (probes.has(probeId)) {
            probe.verdictEl.textContent = `Analyzing "${file.name}" (${pct}% — ${stage})...`;
          }
        },
      });
      if (!resp?.ok) throw new Error(resp?.error || "Failed to decode audio file");
      if (probes.has(probeId)) {
        probe.applyFullScanData(resp);
      }
    } catch (err) {
      if (probes.has(probeId)) {
        probe.verdictEl.className = "verdict fake";
        probe.verdictEl.textContent = `Could not analyze "${file.name}": ${err?.message || err}`;
      }
    }
  }
}

function syncAllProbesWithTabs() {
  for (const probe of probes.values()) {
    probe.syncTabLinkOptions();
    probe.checkTrackChange();
    probe.updateHeaderTitle();
  }
}

// ---------- Multi-Tab Grid Manager ----------

const tabCardMap = new Map();

function isTabBeingProbed(tabId) {
  for (const probe of probes.values()) {
    if (probe.linkedTabId === tabId) return true;
  }
  return false;
}

function createTabCard(tabId) {
  const el = document.createElement("div");
  el.className = "tab-card";
  el.dataset.tabId = String(tabId);

  el.innerHTML = `
    <div class="tab-card-titlebar">
      <img class="tab-icon js-icon" alt="" />
      <div class="tab-info">
        <div class="tab-title js-title"></div>
        <div class="tab-sub js-sub"></div>
      </div>
    </div>

    <div class="tab-card-body">
      <div class="badges js-badges"></div>

      <div class="js-mse-wrap" style="display:flex; flex-direction:column; gap:7px;">
        <div class="metrics-row">
          <div class="big-kbps js-big-kbps"><span class="js-avg">0</span> <span>kbps avg</span></div>
          <div class="mini-stats">
            <div>Instant: <strong class="js-instant">—</strong></div>
            <div>Peak: <strong class="js-peak">—</strong></div>
          </div>
        </div>
        <div class="spark-wrap">
          <div class="spark-head">
            <span>Last 12 Segments</span>
            <span class="spark-hover js-spark-hover"></span>
          </div>
          <canvas class="spark-canvas js-spark-canvas" width="310" height="34"></canvas>
        </div>
        <div class="mime-line js-mime"></div>
      </div>

      <div class="metrics-row js-nonmse-wrap hidden">
        <div class="js-nonmse-msg" style="font-size:11.5px; color:#969696; line-height:1.45;">
          Audio via WebAudio / WebRTC / unmeasured stream.<br/>
          Click <strong>Probe FFT</strong> to inspect its real-time spectrum &amp; LUFS.
        </div>
      </div>
    </div>

    <div class="card-footer">
      <div class="card-footer-left">
        <button class="btn-ghost btn-sm" data-action="focus" data-tab="${tabId}">Go to tab</button>
        <button class="btn-ghost btn-sm js-mute-btn" data-action="mute" data-tab="${tabId}">Mute</button>
      </div>
      <div class="card-footer-right">
        <button class="btn-scan btn-sm js-scan-btn hidden" data-action="scan" data-tab="${tabId}">Scan Full</button>
        <button class="btn-accent btn-sm js-probe-btn" data-action="probe" data-tab="${tabId}">Probe FFT</button>
      </div>
    </div>
  `;

  const hoverEl = el.querySelector(".js-spark-hover");
  const chart = new SmoothBitrateChart(el.querySelector(".js-spark-canvas"), {
    defaultWidth: 310,
    defaultHeight: 34,
    onHover: (val) => {
      hoverEl.textContent = val != null ? `${val} kbps` : "";
    },
  });

  return {
    el,
    chart,
    iconEl: el.querySelector(".js-icon"),
    titleEl: el.querySelector(".js-title"),
    subEl: el.querySelector(".js-sub"),
    badgesEl: el.querySelector(".js-badges"),
    mseWrap: el.querySelector(".js-mse-wrap"),
    nonMseWrap: el.querySelector(".js-nonmse-wrap"),
    nonMseMsg: el.querySelector(".js-nonmse-msg"),
    bigKbpsEl: el.querySelector(".js-big-kbps"),
    instantEl: el.querySelector(".js-instant"),
    peakEl: el.querySelector(".js-peak"),
    mimeEl: el.querySelector(".js-mime"),
    muteBtn: el.querySelector(".js-mute-btn"),
    scanBtn: el.querySelector(".js-scan-btn"),
    probeBtn: el.querySelector(".js-probe-btn"),
  };
}

function renderTabs(tabs) {
  cachedTabs = tabs || [];
  const filtered = onlyAudible ? cachedTabs.filter((t) => t.audible) : cachedTabs;

  const audibleCount = cachedTabs.filter((t) => t.audible).length;
  const trackedTabs = cachedTabs.filter((t) => t.telemetry);
  const topBitrate = trackedTabs.reduce(
    (max, t) => Math.max(max, t.telemetry?.avgKbps || 0),
    0
  );

  document.getElementById("statAudible").textContent = audibleCount;
  document.getElementById("statMse").textContent = trackedTabs.length;
  document.getElementById("statMaxKbps").textContent = topBitrate
    ? `${topBitrate} kbps`
    : "—";
  updateBottomStatusBar();

  const grid = document.getElementById("tabsGrid");

  if (!filtered.length) {
    tabCardMap.forEach((entry) => entry.chart.destroy());
    tabCardMap.clear();
    grid.innerHTML = `
      <div class="empty-grid">
        No audio tabs detected.<br />
        Play music or video in any Chrome tab — live monitor panels will appear here automatically.
      </div>`;
    syncAllProbesWithTabs();
    return;
  }

  const emptyEl = grid.querySelector(".empty-grid");
  if (emptyEl) emptyEl.remove();

  const visibleIds = new Set(filtered.map((t) => t.tabId));
  for (const [id, entry] of tabCardMap.entries()) {
    if (!visibleIds.has(id)) {
      entry.chart.destroy();
      entry.el.remove();
      tabCardMap.delete(id);
    }
  }

  filtered.forEach((item, index) => {
    let entry = tabCardMap.get(item.tabId);
    if (!entry) {
      entry = createTabCard(item.tabId);
      tabCardMap.set(item.tabId, entry);
      grid.appendChild(entry.el);
    }

    const t = item.telemetry;
    const host = t?.host || getHostname(item.url) || "Chrome Tab";
    const trackLine = t?.trackTitle
      ? `${t.trackTitle}${t.trackArtist ? ` — ${t.trackArtist}` : ""}`
      : host;
    const probed = isTabBeingProbed(item.tabId);
    const isLocalFile =
      (item.url && item.url.startsWith("file://")) ||
      (t?.srcUrl && t.srcUrl.startsWith("file://"));

    entry.el.className = `tab-card ${item.audible ? "is-live" : "is-paused"}`;

    if (item.favIconUrl) {
      if (entry.iconEl.src !== item.favIconUrl) entry.iconEl.src = item.favIconUrl;
      entry.iconEl.style.visibility = "visible";
    } else {
      entry.iconEl.style.visibility = "hidden";
    }

    entry.titleEl.textContent = item.title;
    entry.titleEl.title = item.title;
    entry.subEl.textContent = trackLine;
    entry.subEl.title = trackLine;

    const statusBadge = item.audible
      ? `<span class="pill pill-live">LIVE</span>`
      : `<span class="pill pill-paused">PAUSED</span>`;
    const muteBadge = item.muted ? `<span class="pill pill-muted">MUTED</span>` : "";
    const codecBadge = t
      ? `<span class="pill pill-codec">${esc(t.codec.toUpperCase())}</span>`
      : `<span class="pill pill-nonmse">UNMEASURED</span>`;
    const modeBadge =
      t && t.streamMode && t.streamMode !== "MSE"
        ? `<span class="pill pill-direct">${esc(t.streamMode.toUpperCase())}</span>`
        : "";
    const nativeSpec =
      t && (t.nativeBitDepth || t.nativeSampleRate)
        ? `<span class="pill ${t.isZeroPadded ? "pill-padded" : "pill-native"}" title="${esc(
            (t.isZeroPadded
              ? `Zero-Padded: ${t.effectiveBitDepth}-bit audio in ${t.nativeBitDepth}-bit container`
              : t.effectiveBitDepth
              ? `Verified True ${t.effectiveBitDepth}-bit PCM`
              : "Native File Header") + (t.nativeMd5 ? ` | MD5: ${t.nativeMd5}` : "")
          )}">${esc(
            [
              formatBitDepthLabel(t.nativeBitDepth, t.effectiveBitDepth, t.isZeroPadded),
              t.nativeSampleRate ? `${(t.nativeSampleRate / 1000).toFixed(1)} kHz` : "",
            ]
              .filter(Boolean)
              .join(" / ")
          )}</span>`
        : "";
    const probeBadge = probed ? `<span class="pill pill-probe">PROBING FFT</span>` : "";
    entry.badgesEl.innerHTML = `${statusBadge}${muteBadge}${codecBadge}${modeBadge}${nativeSpec}${probeBadge}`;

    entry.muteBtn.textContent = item.muted ? "Unmute" : "Mute";
    entry.scanBtn.classList.toggle("hidden", !isLocalFile);
    entry.probeBtn.textContent = probed ? "+ Probe Again" : "Probe FFT";

    if (t) {
      entry.mseWrap.classList.remove("hidden");
      entry.nonMseWrap.classList.add("hidden");
      const hasRate = t.avgKbps > 0;
      entry.bigKbpsEl.innerHTML = hasRate
        ? `${t.avgKbps} <span>kbps avg</span>`
        : `LIVE <span>stream</span>`;
      entry.instantEl.textContent = hasRate ? `${t.instantKbps} kbps` : "—";
      entry.peakEl.textContent = hasRate ? `${t.peakKbps} kbps` : "—";
      const sizePart =
        t.lastChunkBytes > 0
          ? `${(t.lastChunkBytes / 1024).toFixed(1)} KB / ${t.lastDeltaSec}s (#${t.chunkCount})`
          : `${t.lastDeltaSec}s (#${t.chunkCount})`;
      const encPart = t.nativeVendor ? ` | Enc: ${AA.shortenVendor(t.nativeVendor)}` : "";
      entry.mimeEl.textContent = `${t.mimeType} | ${sizePart}${encPart}`;
      entry.mimeEl.title =
        `${t.mimeType}${t.nativeVendor ? ` | Enc: ${t.nativeVendor}` : ""}${t.nativeMd5 ? ` | MD5 ${t.nativeMd5}` : ""}`;

      entry.chart.update(t);
    } else {
      entry.mseWrap.classList.add("hidden");
      entry.nonMseWrap.classList.remove("hidden");
      if (item.url.startsWith("file://")) {
        entry.nonMseMsg.innerHTML =
          `Local file (<code>file://</code>). Enable <strong>Allow access to file URLs</strong> in <code>chrome://extensions</code> → <strong>Details</strong>, then press <strong>F5</strong>.`;
      } else {
        entry.nonMseMsg.innerHTML =
          `Audio via WebAudio / WebRTC / unmeasured stream.<br/>Click <strong>Probe FFT</strong> to inspect its real-time spectrum &amp; LUFS.`;
      }
    }

    if (grid.children[index] !== entry.el) {
      grid.insertBefore(entry.el, grid.children[index] || null);
    }
  });

  syncAllProbesWithTabs();
}

function refreshTabs() {
  chrome.runtime.sendMessage(
    { target: "background", type: "GET_ALL_AUDIO_TABS" },
    (tabs) => {
      if (chrome.runtime.lastError) return;
      renderTabs(tabs || []);
    }
  );
}

// ---------- Event Listeners ----------

document.getElementById("btnPickFft").addEventListener("click", () => addTabForFft(null));
document.getElementById("btnAddProbeInline").addEventListener("click", () => addTabForFft(null));
document.getElementById("btnStopAllFft").addEventListener("click", stopAllProbes);
document.getElementById("btnRefresh").addEventListener("click", refreshTabs);

document.getElementById("chkOnlyAudible").addEventListener("change", (e) => {
  onlyAudible = e.target.checked;
  userPrefs.onlyAudible = onlyAudible;
  AA.savePrefs({ onlyAudible });
  renderTabs(cachedTabs);
});

document.getElementById("tabsGrid").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const tabId = Number(btn.dataset.tab);
  const action = btn.dataset.action;

  if (action === "focus") {
    chrome.runtime.sendMessage({ target: "background", type: "FOCUS_TAB", tabId });
  } else if (action === "mute") {
    chrome.runtime.sendMessage({ target: "background", type: "TOGGLE_MUTE_TAB", tabId });
  } else if (action === "probe") {
    addTabForFft(tabId);
  } else if (action === "scan") {
    runFullTrackScanForTab(tabId, btn);
  }
});

window.addEventListener("resize", () => {
  tabCardMap.forEach((entry) => entry.chart.resize());
  for (const probe of probes.values()) {
    if (probe.isFullScan) probe.renderFullScanStatic();
  }
  if (compareState.active) renderComparePanel(false);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session") refreshTabs();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.target === "dashboard" && message.type === "TABS_UPDATED") {
    refreshTabs();
    return;
  }

  if (message.target === "ui" && message.type === "FFT_FRAME") {
    const payload = message.payload;
    if (!payload?.capturing) return;

    let remoteProbe = probes.get("remote_popup");
    if (!remoteProbe) {
      remoteProbe = new SpectralProbe({
        id: "remote_popup",
        isRemote: true,
        linkedTabId: payload.tabId ?? null,
        fftSize: payload.fftSize || DEFAULT_FFT_SIZE,
        sampleRate: payload.sampleRate || 48000,
      });
      probes.set("remote_popup", remoteProbe);
      document.getElementById("probesStack").prepend(remoteProbe.el);
      updateProbesLayoutState();
      startUnifiedLoops();
      renderTabs(cachedTabs);

      // Hydrate exact 18s waterfall history from offscreen ring buffer immediately
      chrome.runtime.sendMessage(
        { target: "background", type: "GET_FFT_STATE" },
        (state) => {
          if (chrome.runtime.lastError) return;
          if (state?.capturing && Array.isArray(state.wfHistory) && state.wfHistory.length) {
            const p = probes.get("remote_popup");
            if (p) p.hydrateWaterfall(state.wfHistory);
          }
        }
      );
    }

    remoteProbe.ingestRemoteFrame(payload);
  }
});

// Local File Picker & Direct Drag & Drop support on Dashboard
const localFileInput = document.getElementById("localFileInput");
const dropOverlay = document.getElementById("dropOverlay");

document.getElementById("btnOpenLocalFile").addEventListener("click", () => {
  localFileInput.value = "";
  localFileInput.click();
});
document.getElementById("btnOpenFileInline").addEventListener("click", () => {
  localFileInput.value = "";
  localFileInput.click();
});
localFileInput.addEventListener("change", (e) => {
  if (e.target.files?.length) {
    analyzeDroppedFiles(e.target.files);
  }
});

window.addEventListener("dragenter", (e) => {
  if (!e.dataTransfer?.types?.includes("Files")) return;
  e.preventDefault();
  dragDepth += 1;
  dropOverlay.classList.remove("hidden");
});

window.addEventListener("dragover", (e) => {
  if (!e.dataTransfer?.types?.includes("Files")) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
});

window.addEventListener("dragleave", (e) => {
  if (!e.dataTransfer?.types?.includes("Files")) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.classList.add("hidden");
});

window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.classList.add("hidden");
  if (e.dataTransfer?.files?.length) {
    analyzeDroppedFiles(e.dataTransfer.files);
  }
});

let uiStreamPort = null;
let uiReconnectTimer = null;
function connectUiStreamPort() {
  if (uiStreamPort) return;
  try {
    uiStreamPort = chrome.runtime.connect({ name: "abp_ui_stream" });
    uiStreamPort.onDisconnect.addListener(() => {
      uiStreamPort = null;
      // Reconnect cleanly if background service worker went idle and restarted
      if (uiReconnectTimer) clearTimeout(uiReconnectTimer);
      uiReconnectTimer = setTimeout(() => {
        uiReconnectTimer = null;
        connectUiStreamPort();
      }, 600);
    });
  } catch {
    uiStreamPort = null;
  }
}

// Initialize with persisted user preferences
async function initDashboard() {
  connectUiStreamPort();
  userPrefs = await AA.loadPrefs();
  onlyAudible = Boolean(userPrefs.onlyAudible);
  const chk = document.getElementById("chkOnlyAudible");
  if (chk) chk.checked = onlyAudible;
  injectV12Styles();
  const pickBtn = document.getElementById("btnPickFft");
  if (pickBtn && pickBtn.parentNode && !document.getElementById("btnCompareTop")) {
    const cmpTop = document.createElement("button");
    cmpTop.id = "btnCompareTop";
    cmpTop.className = "btn-ghost hidden";
    cmpTop.textContent = "Compare A/B";
    cmpTop.title = "Open A/B Overlaid Spectrum & Metric Delta Comparison";
    cmpTop.addEventListener("click", () => {
      if (compareState.active) {
        compareState.active = false;
        if (abPanelEl) abPanelEl.classList.add("hidden");
        syncProbeCompareButtons();
      } else {
        openCompareStudio(null);
      }
    });
    pickBtn.parentNode.insertBefore(cmpTop, pickBtn.nextSibling);
  }
  updateProbesLayoutState();
  refreshTabs();
}

initDashboard();
