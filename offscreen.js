const AA = globalThis.AudioAnalyzer;

let mediaStream = null;
let audioCtx = null;
let analyser = null;
let analyserL = null;
let analyserR = null;
let kAnalyserL = null;
let kAnalyserR = null;
let timerId = null;

let capturedTabId = null;
let sampleRate = 48000;
let freqData = null;
let timeDataL = null;
let timeDataR = null;
let kTimeDataL = null;
let kTimeDataR = null;
let maxHold = null;

let totalFrames = 0;
let activeFrames = 0;
let overallMaxDb = -160;
let cachedCutoffHz = null;
let cachedRefDb = -140;
let cachedIsBrickwall = false;
let latestFrame = null;
let resetSeq = 0;

// Calibrated 30 cols/sec Waterfall History ring buffer (540 cols = exact 18.0s)
const WF_HISTORY_COLS_PER_SEC = 30;
const MAX_WF_HISTORY_COLS = 540;
let wfHistory = [];
let wfHistPendingBins = null;
let wfHistLastTs = 0;
let wfHistAccumSec = 0;

// Rolling Dynamic Range, Phase Correlation & Full EBU R128 Tracker
let smoothCrestDb = null;
let smoothPhaseCorr = null;
const INTERVAL_MS = 30;
const ebuTracker = new AA.EbuR128Tracker(INTERVAL_MS);

let currentFftSize = AA.DEFAULT_FFT_SIZE;
const TIME_FFT_SIZE = 2048;
const CUTOFF_EVERY_N_TICKS = 4;
const DISPLAY_BINS = 128;
const MIN_DB = -105;
const MAX_DB = -15;

function resetSpectrum() {
  resetSeq += 1;
  if (analyser) {
    maxHold = new Float32Array(analyser.frequencyBinCount).fill(-140);
  }
  totalFrames = 0;
  activeFrames = 0;
  overallMaxDb = -160;
  cachedCutoffHz = null;
  cachedRefDb = -140;
  cachedIsBrickwall = false;
  latestFrame = null;
  wfHistory = [];
  wfHistPendingBins = null;
  wfHistLastTs = 0;
  wfHistAccumSec = 0;
  smoothCrestDb = null;
  smoothPhaseCorr = null;
  ebuTracker.reset();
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
  analyser = null;
  analyserL = null;
  analyserR = null;
  kAnalyserL = null;
  kAnalyserR = null;
  capturedTabId = null;
  latestFrame = null;
  wfHistory = [];
  wfHistPendingBins = null;
  wfHistLastTs = 0;
  wfHistAccumSec = 0;
  smoothCrestDb = null;
  smoothPhaseCorr = null;
  ebuTracker.reset();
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

  if (rmsDbfs > -55 && peakDbfs > -50) {
    const instantCrest = Math.max(0, Math.min(35, peakDbfs - rmsDbfs));
    smoothCrestDb =
      smoothCrestDb === null ? instantCrest : smoothCrestDb + (instantCrest - smoothCrestDb) * 0.04;
  }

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
    crestDb: smoothCrestDb !== null ? Math.round(smoothCrestDb * 10) / 10 : null,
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

function recordCalibratedWaterfallHistory(liveBins) {
  const now = performance.now();
  if (!wfHistPendingBins || wfHistPendingBins.length !== liveBins.length) {
    wfHistPendingBins = Float32Array.from(liveBins);
  } else {
    for (let i = 0; i < liveBins.length; i++) {
      if (liveBins[i] > wfHistPendingBins[i]) wfHistPendingBins[i] = liveBins[i];
    }
  }

  if (!wfHistLastTs) {
    wfHistLastTs = now;
    wfHistory.push(quantizeColumnForHistory(wfHistPendingBins));
    wfHistPendingBins = null;
    return;
  }

  const dtSec = Math.min((now - wfHistLastTs) / 1000, 0.2);
  wfHistLastTs = now;
  wfHistAccumSec += dtSec;

  const stepSec = 1 / WF_HISTORY_COLS_PER_SEC;
  let steps = 0;
  while (wfHistAccumSec >= stepSec && steps < 4) {
    wfHistory.push(quantizeColumnForHistory(wfHistPendingBins || liveBins));
    if (wfHistory.length > MAX_WF_HISTORY_COLS) wfHistory.shift();
    wfHistAccumSec -= stepSec;
    steps += 1;
  }
  if (steps > 0) {
    wfHistPendingBins = null;
    if (steps === 4) wfHistAccumSec = 0;
  }
}

function analyzeTick() {
  if (!analyser || !freqData || !maxHold) return;

  analyser.getFloatFrequencyData(freqData);
  if (analyserL && analyserR && timeDataL && timeDataR) {
    analyserL.getFloatTimeDomainData(timeDataL);
    analyserR.getFloatTimeDomainData(timeDataR);
  }
  if (kAnalyserL && kAnalyserR && kTimeDataL && kTimeDataR) {
    kAnalyserL.getFloatTimeDomainData(kTimeDataL);
    kAnalyserR.getFloatTimeDomainData(kTimeDataR);
  }
  totalFrames += 1;

  const binHz = sampleRate / currentFftSize;
  const midStart = Math.min(freqData.length - 1, Math.floor(300 / binHz));
  const midEnd = Math.min(freqData.length - 1, Math.max(midStart, Math.floor(5000 / binHz)));

  let frameMidPeak = -160;
  for (let i = midStart; i <= midEnd; i++) {
    if (freqData[i] > frameMidPeak) frameMidPeak = freqData[i];
  }
  if (frameMidPeak > overallMaxDb) overallMaxDb = frameMidPeak;

  if (frameMidPeak > -64) {
    activeFrames += 1;
    for (let i = 0; i < freqData.length; i++) {
      if (freqData[i] > maxHold[i]) {
        maxHold[i] = freqData[i];
      }
    }
  }

  if (totalFrames % CUTOFF_EVERY_N_TICKS === 0 || cachedCutoffHz === null) {
    const res = AA.detectCutoffHz(maxHold, sampleRate, currentFftSize);
    cachedCutoffHz = res.cutoffHz;
    cachedRefDb = res.refDb;
    cachedIsBrickwall = res.isBrickwall;
  }

  const activeSeconds = Number(((activeFrames * INTERVAL_MS) / 1000).toFixed(1));
  const drmSilentWarning =
    totalFrames * INTERVAL_MS > 3000 && activeFrames === 0 && overallMaxDb < -95;

  const liveBins = AA.downsampleForCanvas(freqData, DISPLAY_BINS);
  const maxBins = AA.downsampleForCanvas(maxHold, DISPLAY_BINS);
  const logLiveBins = AA.computeLog31Bins(freqData, sampleRate, currentFftSize);
  const logMaxBins = AA.computeLog31Bins(maxHold, sampleRate, currentFftSize);
  const dynamics = computeStereoAndEbu(timeDataL, timeDataR, kTimeDataL, kTimeDataR);

  recordCalibratedWaterfallHistory(liveBins);

  latestFrame = {
    capturing: true,
    tabId: capturedTabId,
    resetSeq,
    fftSize: currentFftSize,
    sampleRate,
    nyquist: sampleRate / 2,
    activeSeconds,
    cutoffHz: cachedCutoffHz,
    isBrickwall: cachedIsBrickwall,
    refDb: Math.round(cachedRefDb),
    drmSilentWarning,
    liveBins,
    maxBins,
    logLiveBins,
    logMaxBins,
    ...dynamics,
  };

  chrome.runtime
    .sendMessage({
      target: "ui",
      type: "FFT_FRAME",
      payload: latestFrame,
    })
    .catch(() => {});
}

function setFftSize(newSize) {
  const valid = AA.sanitizeFftSize(newSize);
  if (valid === currentFftSize && analyser) return currentFftSize;
  const prevFftSize = currentFftSize;
  currentFftSize = valid;
  if (analyser) {
    const prevMaxHold = maxHold;
    analyser.fftSize = currentFftSize;
    const newBins = analyser.frequencyBinCount;
    freqData = new Float32Array(newBins);
    maxHold = AA.resampleMaxHold(prevMaxHold, prevFftSize, newBins, currentFftSize);
    // Preserve activeFrames, wfHistory, EBU R128 & Stereo state on FFT switches
    const res = AA.detectCutoffHz(maxHold, sampleRate, currentFftSize);
    if (res.cutoffHz) {
      cachedCutoffHz = res.cutoffHz;
      cachedRefDb = res.refDb;
      cachedIsBrickwall = res.isBrickwall;
    }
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

  analyser = audioCtx.createAnalyser();
  analyser.fftSize = currentFftSize;
  analyser.smoothingTimeConstant = 0.0;
  source.connect(analyser);
  source.connect(audioCtx.destination);

  // Explicit 2-channel upmix bus ensures Mono streams populate both L & R (Φ = +1.00)
  const stereoBus = audioCtx.createGain();
  stereoBus.channelCount = 2;
  stereoBus.channelCountMode = "explicit";
  stereoBus.channelInterpretation = "speakers";
  source.connect(stereoBus);

  const splitter = audioCtx.createChannelSplitter(2);
  analyserL = audioCtx.createAnalyser();
  analyserR = audioCtx.createAnalyser();
  analyserL.fftSize = TIME_FFT_SIZE;
  analyserR.fftSize = TIME_FFT_SIZE;
  stereoBus.connect(splitter);
  splitter.connect(analyserL, 0);
  splitter.connect(analyserR, 1);

  // ITU-R BS.1770-4 / EBU R128 K-Weighting chain
  const kShelf = audioCtx.createBiquadFilter();
  kShelf.type = "highshelf";
  kShelf.frequency.value = 1681.974;
  kShelf.gain.value = 3.9998;

  const kHighpass = audioCtx.createBiquadFilter();
  kHighpass.type = "highpass";
  kHighpass.frequency.value = 38.135;
  kHighpass.Q.value = 0.5003;

  const kSplitter = audioCtx.createChannelSplitter(2);
  kAnalyserL = audioCtx.createAnalyser();
  kAnalyserR = audioCtx.createAnalyser();
  kAnalyserL.fftSize = TIME_FFT_SIZE;
  kAnalyserR.fftSize = TIME_FFT_SIZE;

  stereoBus.connect(kShelf);
  kShelf.connect(kHighpass);
  kHighpass.connect(kSplitter);
  kSplitter.connect(kAnalyserL, 0);
  kSplitter.connect(kAnalyserR, 1);

  freqData = new Float32Array(analyser.frequencyBinCount);
  timeDataL = new Float32Array(TIME_FFT_SIZE);
  timeDataR = new Float32Array(TIME_FFT_SIZE);
  kTimeDataL = new Float32Array(TIME_FFT_SIZE);
  kTimeDataR = new Float32Array(TIME_FFT_SIZE);
  maxHold = new Float32Array(analyser.frequencyBinCount).fill(-140);

  capturedTabId = tabId;
  resetSeq += 1;
  totalFrames = 0;
  activeFrames = 0;
  overallMaxDb = -160;
  cachedCutoffHz = null;
  cachedRefDb = -140;
  cachedIsBrickwall = false;
  wfHistory = [];
  wfHistPendingBins = null;
  wfHistLastTs = 0;
  wfHistAccumSec = 0;
  smoothCrestDb = null;
  smoothPhaseCorr = null;
  ebuTracker.reset();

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

  if (message.type === "OFFSCREEN_SET_FFT_SIZE") {
    const applied = setFftSize(message.fftSize);
    sendResponse({ ok: true, fftSize: applied });
    return;
  }

  if (message.type === "OFFSCREEN_GET_STATE") {
    sendResponse(
      latestFrame
        ? { ...latestFrame, wfHistory, wfHistoryColsPerSec: WF_HISTORY_COLS_PER_SEC }
        : {
            capturing: Boolean(mediaStream),
            tabId: capturedTabId,
            resetSeq,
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
