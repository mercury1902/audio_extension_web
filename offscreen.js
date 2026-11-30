const AA = globalThis.AudioAnalyzer;

let mediaStream = null;
let audioCtx = null;
let fftAnalyserL = null;
let fftAnalyserR = null;
let fftAnalyserM = null;
let fftAnalyserS = null;
let analyserL = null;
let analyserR = null;
let kAnalyserL = null;
let kAnalyserR = null;
let timerId = null;

let capturedTabId = null;
let sampleRate = 48000;
let currentChannelMode = "lr";
let freqDataByMode = null;
let freqDataL = null;
let freqDataR = null;
let timeDataL = null;
let timeDataR = null;
let kTimeDataL = null;
let kTimeDataR = null;
let maxHoldByMode = null;
let avgAccumByMode = null;
let avgSpecByMode = null;

let totalFrames = 0;
let activeFrames = 0;
let overallMaxDb = -160;
let cachedCutoffByMode = {
  lr: { cutoffHz: null, refDb: -140, isBrickwall: false },
  mid: { cutoffHz: null, refDb: -140, isBrickwall: false },
  side: { cutoffHz: null, refDb: -140, isBrickwall: false },
};
let latestFrame = null;
let resetSeq = 0;
let uiActive = true;

// Calibrated 30 cols/sec Waterfall History ring buffers per channel mode (540 cols = 18.0s)
const WF_HISTORY_COLS_PER_SEC = 30;
const MAX_WF_HISTORY_COLS = 540;
let wfHistoryByMode = { lr: [], mid: [], side: [] };
let wfHistPendingByMode = { lr: null, mid: null, side: null };
let wfHistLastTs = 0;
let wfHistAccumSec = 0;

// Live DR14 (TT Dynamic Range), Phase Correlation & Full EBU R128 Tracker
let smoothPhaseCorr = null;
const INTERVAL_MS = 25; // Exact divisor of 100ms hop, 400ms Momentary & 3000ms Short-Term
const ebuTracker = new AA.EbuR128Tracker(INTERVAL_MS);
const drTracker = new AA.Dr14Tracker(INTERVAL_MS);

let currentFftSize = AA.DEFAULT_FFT_SIZE;
const TIME_FFT_SIZE = 2048;
const CUTOFF_EVERY_N_TICKS = 5; // 125ms cutoff update cadence
const DISPLAY_BINS = 128;
const MIN_DB = -105;
const MAX_DB = -15;

function initModeBuffers(bins) {
  freqDataByMode = {
    lr: new Float32Array(bins),
    mid: new Float32Array(bins),
    side: new Float32Array(bins),
  };
  freqDataL = new Float32Array(bins);
  freqDataR = new Float32Array(bins);
  maxHoldByMode = {
    lr: new Float32Array(bins).fill(-140),
    mid: new Float32Array(bins).fill(-140),
    side: new Float32Array(bins).fill(-140),
  };
  avgAccumByMode = {
    lr: new Float64Array(bins),
    mid: new Float64Array(bins),
    side: new Float64Array(bins),
  };
  avgSpecByMode = {
    lr: new Float32Array(bins).fill(-140),
    mid: new Float32Array(bins).fill(-140),
    side: new Float32Array(bins).fill(-140),
  };
}

function resetCachedCutoffs() {
  cachedCutoffByMode = {
    lr: { cutoffHz: null, refDb: -140, isBrickwall: false },
    mid: { cutoffHz: null, refDb: -140, isBrickwall: false },
    side: { cutoffHz: null, refDb: -140, isBrickwall: false },
  };
}

function resetSpectrum() {
  resetSeq += 1;
  if (fftAnalyserL) {
    initModeBuffers(fftAnalyserL.frequencyBinCount);
  }
  totalFrames = 0;
  activeFrames = 0;
  overallMaxDb = -160;
  resetCachedCutoffs();
  latestFrame = null;
  wfHistoryByMode = { lr: [], mid: [], side: [] };
  wfHistPendingByMode = { lr: null, mid: null, side: null };
  wfHistLastTs = 0;
  wfHistAccumSec = 0;
  smoothPhaseCorr = null;
  ebuTracker.reset();
  drTracker.reset();
}

function stopCapture() {
  if (timerId) {
    clearInterval(timerId);
    timerId = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  fftAnalyserL = null;
  fftAnalyserR = null;
  fftAnalyserM = null;
  fftAnalyserS = null;
  analyserL = null;
  analyserR = null;
  kAnalyserL = null;
  kAnalyserR = null;
  capturedTabId = null;
  latestFrame = null;
  freqDataByMode = null;
  freqDataL = null;
  freqDataR = null;
  maxHoldByMode = null;
  avgAccumByMode = null;
  avgSpecByMode = null;
  resetCachedCutoffs();
  wfHistoryByMode = { lr: [], mid: [], side: [] };
  wfHistPendingByMode = { lr: null, mid: null, side: null };
  wfHistLastTs = 0;
  wfHistAccumSec = 0;
  smoothPhaseCorr = null;
  ebuTracker.reset();
  drTracker.reset();
}

function computeStereoAndEbu(bufL, bufR, kBufL, kBufR) {
  const n = bufL.length;
  let sumSqL = 0;
  let sumSqR = 0;
  let sumLR = 0;
  let peakL = 0;
  let peakR = 0;

  for (let i = 0; i < n; i++) {
    const l = bufL[i];
    const r = bufR[i];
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

  const tpAbs = Math.max(AA.estimateTruePeakAbs(bufL), AA.estimateTruePeakAbs(bufR));
  const peakLDbfs = peakL > 1e-7 ? 20 * Math.log10(peakL) : -140;
  const peakRDbfs = peakR > 1e-7 ? 20 * Math.log10(peakR) : -140;
  const rmsLDbfs = rmsL > 1e-7 ? 20 * Math.log10(rmsL) : -140;
  const rmsRDbfs = rmsR > 1e-7 ? 20 * Math.log10(rmsR) : -140;
  const peakDbfs = peakMono > 1e-7 ? 20 * Math.log10(peakMono) : -140;
  const rmsDbfs = rmsMono > 1e-7 ? 20 * Math.log10(rmsMono) : -140;
  const truePeakDbtp = tpAbs > 1e-7 ? 20 * Math.log10(tpAbs) : -140;

  const dr14Db = drTracker.pushStats(sumSqL / n, sumSqR / n, peakL, peakR);

  const denom = Math.sqrt(sumSqL * sumSqR);
  if (denom > 1e-9 && rmsDbfs > -62) {
    const corr = Math.max(-1, Math.min(1, sumLR / denom));
    smoothPhaseCorr =
      smoothPhaseCorr === null ? corr : smoothPhaseCorr + (corr - smoothPhaseCorr) * 0.18;
  }

  const ebu = ebuTracker.pushFrame(kBufL, kBufR, truePeakDbtp);

  return {
    peakDbfs: Math.round(peakDbfs * 10) / 10,
    rmsDbfs: Math.round(rmsDbfs * 10) / 10,
    peakLDbfs: Math.round(peakLDbfs * 10) / 10,
    peakRDbfs: Math.round(peakRDbfs * 10) / 10,
    rmsLDbfs: Math.round(rmsLDbfs * 10) / 10,
    rmsRDbfs: Math.round(rmsRDbfs * 10) / 10,
    truePeakDbtp: Math.round(truePeakDbtp * 10) / 10,
    crestDb: dr14Db,
    phaseCorr: smoothPhaseCorr !== null ? Math.round(smoothPhaseCorr * 100) / 100 : null,
    ...ebu,
  };
}

function quantizeColumnForHistory(dbBins) {
  const span = MAX_DB - MIN_DB;
  const col = new Array(dbBins.length);
  for (let i = 0; i < dbBins.length; i++) {
    const norm = Math.max(0, Math.min(1, (dbBins[i] - MIN_DB) / span));
    col[i] = Math.round(norm * 255);
  }
  return col;
}

function recordCalibratedWaterfallHistory(binsByMode) {
  const now = performance.now();
  const modes = ["lr", "mid", "side"];

  for (const m of modes) {
    const src = binsByMode[m];
    const pend = wfHistPendingByMode[m];
    if (!pend || pend.length !== src.length) {
      wfHistPendingByMode[m] = Float32Array.from(src);
    } else {
      for (let i = 0; i < src.length; i++) {
        if (src[i] > pend[i]) pend[i] = src[i];
      }
    }
  }

  if (!wfHistLastTs) {
    wfHistLastTs = now;
    for (const m of modes) {
      wfHistoryByMode[m].push(quantizeColumnForHistory(wfHistPendingByMode[m]));
      wfHistPendingByMode[m] = null;
    }
    return;
  }

  const dtSec = Math.min((now - wfHistLastTs) / 1000, 0.2);
  wfHistLastTs = now;
  wfHistAccumSec += dtSec;

  const stepSec = 1 / WF_HISTORY_COLS_PER_SEC;
  let steps = 0;
  while (wfHistAccumSec >= stepSec && steps < 4) {
    for (const m of modes) {
      const hist = wfHistoryByMode[m];
      hist.push(quantizeColumnForHistory(wfHistPendingByMode[m] || binsByMode[m]));
      if (hist.length > MAX_WF_HISTORY_COLS) hist.shift();
    }
    wfHistAccumSec -= stepSec;
    steps += 1;
  }
  if (steps > 0) {
    for (const m of modes) wfHistPendingByMode[m] = null;
    if (steps === 4) wfHistAccumSec = 0;
  }
}

function readAllChannelSpectra() {
  fftAnalyserL.getFloatFrequencyData(freqDataL);
  fftAnalyserR.getFloatFrequencyData(freqDataR);
  const lr = freqDataByMode.lr;
  for (let i = 0; i < lr.length; i++) {
    const l = freqDataL[i];
    const r = freqDataR[i];
    lr[i] = l > r ? l : r;
  }
  if (fftAnalyserM) fftAnalyserM.getFloatFrequencyData(freqDataByMode.mid);
  if (fftAnalyserS) fftAnalyserS.getFloatFrequencyData(freqDataByMode.side);
}

function refreshCutoffForMode(mode) {
  if (!maxHoldByMode) return;
  const maxH = maxHoldByMode[mode];
  const avgS = avgSpecByMode[mode];
  const avgA = avgAccumByMode[mode];
  if (avgS && avgA && activeFrames > 0) {
    const invFrames = 1 / activeFrames;
    for (let i = 0; i < avgS.length; i++) {
      avgS[i] = avgA[i] * invFrames;
    }
  }
  const res = AA.detectCutoffHz(
    maxH,
    sampleRate,
    currentFftSize,
    activeFrames > 0 ? avgS : null
  );
  cachedCutoffByMode[mode] = {
    cutoffHz: res.cutoffHz,
    refDb: res.refDb,
    isBrickwall: res.isBrickwall,
  };
}

function analyzeTick() {
  if (!fftAnalyserL || !fftAnalyserR || !freqDataByMode || !maxHoldByMode) return;

  readAllChannelSpectra();
  if (analyserL && analyserR && timeDataL && timeDataR) {
    analyserL.getFloatTimeDomainData(timeDataL);
    analyserR.getFloatTimeDomainData(timeDataR);
  }
  if (kAnalyserL && kAnalyserR && kTimeDataL && kTimeDataR) {
    kAnalyserL.getFloatTimeDomainData(kTimeDataL);
    kAnalyserR.getFloatTimeDomainData(kTimeDataR);
  }
  totalFrames += 1;

  const lrFreq = freqDataByMode.lr;
  const binHz = sampleRate / currentFftSize;
  const midStart = Math.min(lrFreq.length - 1, Math.floor(300 / binHz));
  const midEnd = Math.min(lrFreq.length - 1, Math.max(midStart, Math.floor(5000 / binHz)));

  let frameMidPeak = -160;
  for (let i = midStart; i <= midEnd; i++) {
    if (lrFreq[i] > frameMidPeak) frameMidPeak = lrFreq[i];
  }
  if (frameMidPeak > overallMaxDb) overallMaxDb = frameMidPeak;

  if (frameMidPeak > -64) {
    activeFrames += 1;
    for (const m of ["lr", "mid", "side"]) {
      const fArr = freqDataByMode[m];
      const maxH = maxHoldByMode[m];
      const avgA = avgAccumByMode[m];
      for (let i = 0; i < fArr.length; i++) {
        const raw = fArr[i];
        const val = raw > -140 ? raw : -140;
        if (val > maxH[i]) maxH[i] = val;
        avgA[i] += val;
      }
    }
  }

  const activeCache = cachedCutoffByMode[currentChannelMode];
  if (totalFrames % CUTOFF_EVERY_N_TICKS === 0 || activeCache.cutoffHz === null) {
    refreshCutoffForMode(currentChannelMode);
  }

  const activeSeconds = Number(((activeFrames * INTERVAL_MS) / 1000).toFixed(1));
  const drmSilentWarning =
    totalFrames * INTERVAL_MS > 3000 && activeFrames === 0 && overallMaxDb < -95;

  const binsByMode = {
    lr: AA.downsampleForCanvas(freqDataByMode.lr, DISPLAY_BINS),
    mid: AA.downsampleForCanvas(freqDataByMode.mid, DISPLAY_BINS),
    side: AA.downsampleForCanvas(freqDataByMode.side, DISPLAY_BINS),
  };
  recordCalibratedWaterfallHistory(binsByMode);

  const selFreq = freqDataByMode[currentChannelMode];
  const selMax = maxHoldByMode[currentChannelMode];
  const selCut = cachedCutoffByMode[currentChannelMode];

  const liveBins = binsByMode[currentChannelMode];
  const maxBins = AA.downsampleForCanvas(selMax, DISPLAY_BINS);
  const logLiveBins = AA.computeLog31Bins(selFreq, sampleRate, currentFftSize);
  const logMaxBins = AA.computeLog31Bins(selMax, sampleRate, currentFftSize);
  const dynamics = computeStereoAndEbu(timeDataL, timeDataR, kTimeDataL, kTimeDataR);

  latestFrame = {
    capturing: true,
    tabId: capturedTabId,
    resetSeq,
    channelMode: currentChannelMode,
    fftSize: currentFftSize,
    sampleRate,
    nyquist: sampleRate / 2,
    activeSeconds,
    cutoffHz: selCut.cutoffHz,
    isBrickwall: selCut.isBrickwall,
    refDb: Math.round(selCut.refDb),
    drmSilentWarning,
    liveBins,
    maxBins,
    logLiveBins,
    logMaxBins,
    ...dynamics,
  };

  if (uiActive) {
    chrome.runtime
      .sendMessage({
        target: "ui",
        type: "FFT_FRAME",
        payload: latestFrame,
      })
      .catch(() => {});
  }
}

function setChannelMode(newMode) {
  const valid = AA.sanitizeChannelMode(newMode);
  currentChannelMode = valid;
  if (fftAnalyserL && maxHoldByMode) {
    refreshCutoffForMode(valid);
  }
  return currentChannelMode;
}

function setFftSize(newSize) {
  const valid = AA.sanitizeFftSize(newSize);
  if (valid === currentFftSize && fftAnalyserL) return currentFftSize;
  const prevFftSize = currentFftSize;
  currentFftSize = valid;
  if (fftAnalyserL && fftAnalyserR && maxHoldByMode) {
    const prevMaxByMode = { ...maxHoldByMode };
    const prevAvgByMode = {};
    for (const m of ["lr", "mid", "side"]) {
      if (avgSpecByMode[m] && avgAccumByMode[m] && activeFrames > 0) {
        const invFrames = 1 / activeFrames;
        for (let i = 0; i < avgSpecByMode[m].length; i++) {
          avgSpecByMode[m][i] = avgAccumByMode[m][i] * invFrames;
        }
        prevAvgByMode[m] = avgSpecByMode[m];
      }
    }

    fftAnalyserL.fftSize = currentFftSize;
    fftAnalyserR.fftSize = currentFftSize;
    if (fftAnalyserM) fftAnalyserM.fftSize = currentFftSize;
    if (fftAnalyserS) fftAnalyserS.fftSize = currentFftSize;
    const newBins = fftAnalyserL.frequencyBinCount;

    initModeBuffers(newBins);
    for (const m of ["lr", "mid", "side"]) {
      maxHoldByMode[m] = AA.resampleMaxHold(prevMaxByMode[m], prevFftSize, newBins, currentFftSize);
      if (prevAvgByMode[m] && activeFrames > 0) {
        avgSpecByMode[m] = AA.resampleMaxHold(prevAvgByMode[m], prevFftSize, newBins, currentFftSize);
        for (let i = 0; i < newBins; i++) {
          avgAccumByMode[m][i] = avgSpecByMode[m][i] * activeFrames;
        }
      }
    }
    refreshCutoffForMode(currentChannelMode);
  }
  return currentFftSize;
}

async function startCapture(tabId, streamId, requestedFftSize) {
  stopCapture();
  currentFftSize = AA.sanitizeFftSize(requestedFftSize || currentFftSize);

  // Request raw uncolored tab audio (disable any WebRTC echo/AGC/noise/HPF processing)
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
        optional: [
          { googEchoCancellation: false },
          { googAutoGainControl: false },
          { googNoiseSuppression: false },
          { googHighpassFilter: false },
          { googTypingNoiseDetection: false },
        ],
      },
      video: false,
    });
  } catch {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });
  }

  audioCtx = new AudioContext();
  sampleRate = audioCtx.sampleRate;

  const source = audioCtx.createMediaStreamSource(mediaStream);
  source.connect(audioCtx.destination);

  // Explicit 2-channel upmix bus ensures Mono streams populate both L & R (Φ = +1.00)
  const stereoBus = audioCtx.createGain();
  stereoBus.channelCount = 2;
  stereoBus.channelCountMode = "explicit";
  stereoBus.channelInterpretation = "speakers";
  source.connect(stereoBus);

  // Scale time-domain window at Hi-Res sample rates (e.g. 96 kHz -> 4096 = 42.7 ms > 25 ms tick)
  const timeBufSize = sampleRate > 50000 ? 4096 : TIME_FFT_SIZE;

  // True Stereo L/R split for BOTH FFT spectrum (no anti-phase cancellation) and time-domain meters
  const splitter = audioCtx.createChannelSplitter(2);
  fftAnalyserL = audioCtx.createAnalyser();
  fftAnalyserR = audioCtx.createAnalyser();
  fftAnalyserL.fftSize = currentFftSize;
  fftAnalyserR.fftSize = currentFftSize;
  fftAnalyserL.smoothingTimeConstant = 0.0;
  fftAnalyserR.smoothingTimeConstant = 0.0;

  analyserL = audioCtx.createAnalyser();
  analyserR = audioCtx.createAnalyser();
  analyserL.fftSize = timeBufSize;
  analyserR.fftSize = timeBufSize;

  // Mid = 0.5*(L+R) & Side = 0.5*(L-R) real-time matrix buses
  const midBus = audioCtx.createGain();
  midBus.gain.value = 0.5;
  const sideBus = audioCtx.createGain();
  sideBus.gain.value = 0.5;
  const sideInvertR = audioCtx.createGain();
  sideInvertR.gain.value = -1.0;

  fftAnalyserM = audioCtx.createAnalyser();
  fftAnalyserS = audioCtx.createAnalyser();
  fftAnalyserM.fftSize = currentFftSize;
  fftAnalyserS.fftSize = currentFftSize;
  fftAnalyserM.smoothingTimeConstant = 0.0;
  fftAnalyserS.smoothingTimeConstant = 0.0;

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
  const kChain = AA.createKWeightingNodes(audioCtx);

  const kSplitter = audioCtx.createChannelSplitter(2);
  kAnalyserL = audioCtx.createAnalyser();
  kAnalyserR = audioCtx.createAnalyser();
  kAnalyserL.fftSize = timeBufSize;
  kAnalyserR.fftSize = timeBufSize;

  stereoBus.connect(kChain.input);
  kChain.output.connect(kSplitter);
  kSplitter.connect(kAnalyserL, 0);
  kSplitter.connect(kAnalyserR, 1);

  const bins = fftAnalyserL.frequencyBinCount;
  initModeBuffers(bins);
  timeDataL = new Float32Array(timeBufSize);
  timeDataR = new Float32Array(timeBufSize);
  kTimeDataL = new Float32Array(timeBufSize);
  kTimeDataR = new Float32Array(timeBufSize);

  capturedTabId = tabId;
  uiActive = true;
  resetSeq += 1;
  totalFrames = 0;
  activeFrames = 0;
  overallMaxDb = -160;
  resetCachedCutoffs();
  wfHistoryByMode = { lr: [], mid: [], side: [] };
  wfHistPendingByMode = { lr: null, mid: null, side: null };
  wfHistLastTs = 0;
  wfHistAccumSec = 0;
  smoothPhaseCorr = null;
  ebuTracker.reset();
  drTracker.reset();

  timerId = setInterval(analyzeTick, INTERVAL_MS);
  analyzeTick();
}

async function scanFullTrack(tabId, url, nativeSampleRate, requestedFftSize) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} while reading audio file`);
  const arrayBuffer = await resp.arrayBuffer();
  let fileName = "";
  try {
    fileName = decodeURIComponent(url.split("/").pop() || "");
  } catch {
    fileName = url.split("/").pop() || "";
  }
  return await AA.analyzeAudioArrayBuffer(arrayBuffer, {
    tabId,
    fileName,
    nativeSampleRate,
    fftSize: requestedFftSize || currentFftSize,
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== "offscreen") return;

  if (message.type === "OFFSCREEN_START") {
    startCapture(message.tabId, message.streamId, message.fftSize)
      .then(() => sendResponse({ ok: true, sampleRate, fftSize: currentFftSize }))
      .catch((err) => {
        stopCapture();
        sendResponse({ ok: false, error: err?.message || String(err) });
      });
    return true;
  }

  if (message.type === "OFFSCREEN_STOP") {
    stopCapture();
    sendResponse({ ok: true });
    return;
  }

  if (message.type === "OFFSCREEN_RESET") {
    resetSpectrum();
    sendResponse({ ok: true });
    return;
  }

  if (message.type === "OFFSCREEN_SET_CHANNEL_MODE") {
    const applied = setChannelMode(message.channelMode);
    sendResponse({ ok: true, channelMode: applied });
    return;
  }

  if (message.type === "OFFSCREEN_SET_FFT_SIZE") {
    const applied = setFftSize(message.fftSize);
    sendResponse({ ok: true, fftSize: applied });
    return;
  }

  if (message.type === "OFFSCREEN_SET_UI_ACTIVE") {
    uiActive = Boolean(message.active);
    sendResponse({ ok: true });
    return;
  }

  if (message.type === "OFFSCREEN_GET_STATE") {
    uiActive = true;
    const hist = wfHistoryByMode[currentChannelMode] || [];
    sendResponse(
      latestFrame
        ? {
            ...latestFrame,
            channelMode: currentChannelMode,
            wfHistory: hist,
            wfHistoryColsPerSec: WF_HISTORY_COLS_PER_SEC,
          }
        : {
            capturing: Boolean(mediaStream),
            tabId: capturedTabId,
            resetSeq,
            channelMode: currentChannelMode,
            fftSize: currentFftSize,
            sampleRate,
            nyquist: sampleRate / 2,
            activeSeconds: 0,
            cutoffHz: null,
            isBrickwall: false,
            wfHistory: [],
            wfHistoryColsPerSec: WF_HISTORY_COLS_PER_SEC,
          }
    );
    return true;
  }

  if (message.type === "OFFSCREEN_SCAN_FULL") {
    scanFullTrack(message.tabId, message.url, message.nativeSampleRate || 0, message.fftSize)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, error: err?.message || String(err) })
      );
    return true;
  }
});
