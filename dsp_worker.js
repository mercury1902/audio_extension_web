importScripts("audio_analyzer.js");

self.onmessage = (event) => {
  const { jobId, chLBuffer, chRBuffer, params } = event.data || {};
  if (jobId == null || !chLBuffer) return;

  try {
    const chL = new Float32Array(chLBuffer);
    const chR = chRBuffer ? new Float32Array(chRBuffer) : chL;

    const result = globalThis.AudioAnalyzer.runDecodedPcmAnalysis(
      chL,
      chR,
      { ...params, startTime: performance.now() },
      (percent, stage) => {
        self.postMessage({ type: "PROGRESS", jobId, percent, stage });
      }
    );

    self.postMessage({ type: "RESULT", jobId, result });
  } catch (err) {
    self.postMessage({
      type: "ERROR",
      jobId,
      error: err?.message || String(err),
    });
  }
};
