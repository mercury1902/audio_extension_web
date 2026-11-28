(() => {
  const DEFAULT_FFT_SIZE = 4096;
  const VALID_FFT_SIZES = new Set([512, 1024, 2048, 4096, 8192, 16384]);
  const ABS_GATE_POWER = Math.pow(10, (-70 + 0.691) / 10);
  const LRA_REL_FACTOR = Math.pow(10, -20 / 10); // -20 LU relative gate (EBU Tech 3342)
  const INT_REL_FACTOR = Math.pow(10, -10 / 10); // -10 LU relative gate (ITU-R BS.1770-4)

  const ISO_31_BANDS = [
    20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630,
    800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000,
    12500, 16000, 20000,
  ];

  function sanitizeFftSize(val) {
    const n = Number(val);
    return VALID_FFT_SIZES.has(n) ? n : DEFAULT_FFT_SIZE;
  }

  function percentile(arr, p) {
    if (!arr || !arr.length) return -140;
    const sorted = Array.from(arr).sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
    return sorted[idx];
  }

  function countTrailingZeros32(mask) {
    if (!mask) return 32;
    let c = 0;
    let m = mask >>> 0;
    while ((m & 1) === 0 && c < 32) {
      m >>>= 1;
      c += 1;
    }
    return c;
  }

  function readAscii(view, offset, len) {
    let out = "";
    for (let i = 0; i < len && offset + i < view.byteLength; i++) {
      out += String.fromCharCode(view.getUint8(offset + i));
    }
    return out;
  }

  function inferCodecFromName(name) {
    const lower = String(name || "").toLowerCase();
    if (lower.endsWith(".flac")) return "FLAC";
    if (lower.endsWith(".wav") || lower.endsWith(".wave")) return "WAV";
    if (lower.endsWith(".mp3")) return "MP3";
    if (lower.endsWith(".opus")) return "Opus";
    if (lower.endsWith(".ogg") || lower.endsWith(".oga")) return "Vorbis";
    if (lower.endsWith(".m4a") || lower.endsWith(".aac") || lower.endsWith(".mp4")) return "AAC";
    if (lower.endsWith(".webm")) return "Opus";
    if (lower.endsWith(".aiff") || lower.endsWith(".aif")) return "AIFF";
    return "Audio";
  }

  // Exact integer PCM zero-pad inspection for WAV data chunk (16 / 24 / 32-bit PCM)
  function inspectWavPcmBitDepth(view, dataOffset, dataSize, bitDepth) {
    const bytesPerSample = bitDepth >> 3;
    if (bytesPerSample < 2 || bytesPerSample > 4) return null;
    const available = Math.min(dataSize, view.byteLength - dataOffset);
    const totalSamples = Math.floor(available / bytesPerSample);
    if (totalSamples < 64) return null;

    const maxToCheck = 120000;
    const stride = Math.max(1, Math.floor(totalSamples / maxToCheck));
    let orMask = 0;
    let nonZeroCount = 0;

    for (let s = 0; s < totalSamples; s += stride) {
      const pos = dataOffset + s * bytesPerSample;
      let val = 0;
      if (bytesPerSample === 2) {
        val = view.getUint16(pos, true);
      } else if (bytesPerSample === 3) {
        val =
          view.getUint8(pos) |
          (view.getUint8(pos + 1) << 8) |
          (view.getUint8(pos + 2) << 16);
      } else {
        val = view.getUint32(pos, true);
      }
      if (val !== 0) {
        orMask |= val;
        nonZeroCount += 1;
      }
    }

    if (nonZeroCount < 32 || orMask === 0) return null;
    const tz = Math.min(bitDepth, countTrailingZeros32(orMask));
    const effectiveBitDepth = Math.max(1, bitDepth - tz);
    const isZeroPadded = bitDepth >= 24 && effectiveBitDepth <= bitDepth - 4;
    return {
      effectiveBitDepth,
      isZeroPadded,
      trailingZeroBits: tz,
      bitDepthSource: "wav-pcm",
    };
  }

  // Pure JS Byte Parser for native FLAC STREAMINFO and WAV fmt + data headers
  function parseAudioHeader(arrayBuffer, fileName = "") {
    const fallbackCodec = inferCodecFromName(fileName);
    if (!arrayBuffer || arrayBuffer.byteLength < 36) {
      return {
        codec: fallbackCodec,
        sampleRate: 0,
        bitDepth: 0,
        channels: 0,
        md5: "",
        effectiveBitDepth: 0,
        isZeroPadded: false,
        bitDepthSource: "",
      };
    }

    const view = new DataView(arrayBuffer);

    // FLAC: "fLaC"
    if (readAscii(view, 0, 4) === "fLaC") {
      let offset = 4;
      while (offset + 4 <= view.byteLength) {
        const headerByte = view.getUint8(offset);
        const isLast = (headerByte & 0x80) !== 0;
        const blockType = headerByte & 0x7f;
        const blockLen =
          (view.getUint8(offset + 1) << 16) |
          (view.getUint8(offset + 2) << 8) |
          view.getUint8(offset + 3);
        offset += 4;

        if (blockType === 0 && offset + 34 <= view.byteLength) {
          const b10 = view.getUint8(offset + 10);
          const b11 = view.getUint8(offset + 11);
          const b12 = view.getUint8(offset + 12);
          const b13 = view.getUint8(offset + 13);

          const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
          const channels = ((b12 >> 1) & 0x07) + 1;
          const bitDepth = (((b12 & 0x01) << 4) | (b13 >> 4)) + 1;

          let md5 = "";
          let nonZero = false;
          for (let i = 0; i < 16; i++) {
            const b = view.getUint8(offset + 18 + i);
            if (b !== 0) nonZero = true;
            md5 += b.toString(16).padStart(2, "0");
          }

          return {
            codec: "FLAC",
            sampleRate: sampleRate > 0 ? sampleRate : 0,
            bitDepth: bitDepth > 0 ? bitDepth : 0,
            channels: channels > 0 ? channels : 0,
            md5: nonZero ? md5 : "",
            effectiveBitDepth: 0,
            isZeroPadded: false,
            bitDepthSource: "",
          };
        }

        offset += blockLen;
        if (isLast || blockLen <= 0) break;
      }
    }

    // WAV: RIFF .... WAVE
    if (readAscii(view, 0, 4) === "RIFF" && readAscii(view, 8, 4) === "WAVE") {
      let offset = 12;
      let audioFormat = 0;
      let channels = 0;
      let sampleRate = 0;
      let bitDepth = 0;
      let pcmCheck = null;

      while (offset + 8 <= view.byteLength) {
        const chunkId = readAscii(view, offset, 4);
        const chunkSize = view.getUint32(offset + 4, true);
        offset += 8;

        if (chunkId === "fmt " && offset + 16 <= view.byteLength) {
          audioFormat = view.getUint16(offset, true);
          channels = view.getUint16(offset + 2, true);
          sampleRate = view.getUint32(offset + 4, true);
          bitDepth = view.getUint16(offset + 14, true);
          if (audioFormat === 0xfffe && offset + 26 <= view.byteLength) {
            // WAVE_FORMAT_EXTENSIBLE: check subformat tag (1 = PCM)
            const subFmt = view.getUint16(offset + 24, true);
            if (subFmt === 1) audioFormat = 1;
          }
        } else if (chunkId === "data" && audioFormat === 1 && bitDepth >= 16) {
          pcmCheck = inspectWavPcmBitDepth(view, offset, chunkSize, bitDepth);
          break;
        }

        offset += chunkSize + (chunkSize % 2);
        if (chunkSize === 0) break;
      }

      if (sampleRate > 0 || bitDepth > 0) {
        return {
          codec: "WAV",
          sampleRate,
          bitDepth,
          channels,
          md5: "",
          effectiveBitDepth: pcmCheck?.effectiveBitDepth || 0,
          isZeroPadded: Boolean(pcmCheck?.isZeroPadded),
          bitDepthSource: pcmCheck?.bitDepthSource || "",
        };
      }
    }

    return {
      codec: fallbackCodec,
      sampleRate: 0,
      bitDepth: 0,
      channels: 0,
      md5: "",
      effectiveBitDepth: 0,
      isZeroPadded: false,
      bitDepthSource: "",
    };
  }

  // Zero-Pad Bit-Depth forensic check on decoded Float32 PCM (works for 24-bit FLAC & WAV)
  function analyzeBitDepthFromDecoded(chL, chR, headerMeta, decodedSr) {
    if (headerMeta?.bitDepthSource === "wav-pcm" && headerMeta.effectiveBitDepth > 0) {
      return {
        declaredBitDepth: headerMeta.bitDepth || 0,
        effectiveBitDepth: headerMeta.effectiveBitDepth,
        isZeroPadded: Boolean(headerMeta.isZeroPadded),
        bitDepthSource: "wav-pcm",
      };
    }

    const declared = headerMeta?.bitDepth || 0;
    const nativeSr = headerMeta?.sampleRate || 0;
    if (declared < 16 || !chL || !chL.length) {
      return {
        declaredBitDepth: declared,
        effectiveBitDepth: 0,
        isZeroPadded: false,
        bitDepthSource: "",
      };
    }

    // Float32 preserves exact 24-bit integer grid only when decoded at native sample rate (no resampling)
    if (nativeSr > 0 && decodedSr !== nativeSr) {
      return {
        declaredBitDepth: declared,
        effectiveBitDepth: 0,
        isZeroPadded: false,
        bitDepthSource: "resampled",
      };
    }

    const SCALE_24 = 8388608; // 2^23
    const len = chL.length;
    const stride = Math.max(1, Math.floor(len / 80000));
    let orMask = 0;
    let nonZero = 0;
    let gridAligned = 0;

    for (let i = 0; i < len; i += stride) {
      const samples = chR && chR !== chL ? [chL[i], chR[i]] : [chL[i]];
      for (let k = 0; k < samples.length; k++) {
        const s = samples[k];
        if (s === 0) continue;
        const absS = s < 0 ? -s : s;
        if (absS < 1e-8 || absS >= 1.0) continue;
        nonZero += 1;
        const scaled = absS * SCALE_24;
        const rounded = Math.round(scaled);
        if (Math.abs(scaled - rounded) < 0.02) {
          gridAligned += 1;
          if (rounded > 0) {
            orMask |= rounded & 0xffffff;
          }
        }
      }
    }

    // Require strong integer-grid alignment so floating-point / lossy tracks aren't misread
    if (nonZero < 64 || gridAligned / nonZero < 0.92 || orMask === 0) {
      return {
        declaredBitDepth: declared,
        effectiveBitDepth: 0,
        isZeroPadded: false,
        bitDepthSource: "",
      };
    }

    const tz = Math.min(24, countTrailingZeros32(orMask));
    const effective = Math.min(declared, Math.max(1, 24 - tz));
    const isZeroPadded = declared >= 24 && effective <= declared - 4;

    return {
      declaredBitDepth: declared,
      effectiveBitDepth: effective,
      isZeroPadded,
      bitDepthSource: "pcm-grid",
    };
  }

  // 4x oversampled True Peak estimator using Catmull-Rom cubic interpolation
  function estimateTruePeakAbs(buf) {
    let peak = 0;
    const n = buf.length;
    for (let i = 0; i < n; i++) {
      const a = buf[i] < 0 ? -buf[i] : buf[i];
      if (a > peak) peak = a;
    }
    if (peak < 0.25 || n < 4) return peak;

    const checkFloor = Math.max(0.25, peak * 0.72);
    for (let i = 1; i < n - 2; i++) {
      const y1 = buf[i];
      const y2 = buf[i + 1];
      if ((y1 < 0 ? -y1 : y1) < checkFloor && (y2 < 0 ? -y2 : y2) < checkFloor) continue;

      const y0 = buf[i - 1];
      const y3 = buf[i + 2];
      const c0 = 2 * y1;
      const c1 = -y0 + y2;
      const c2 = 2 * y0 - 5 * y1 + 4 * y2 - y3;
      const c3 = -y0 + 3 * y1 - 3 * y2 + y3;

      const p25 = Math.abs(0.5 * (c0 + c1 * 0.25 + c2 * 0.0625 + c3 * 0.015625));
      const p50 = Math.abs(0.5 * (c0 + c1 * 0.5 + c2 * 0.25 + c3 * 0.125));
      const p75 = Math.abs(0.5 * (c0 + c1 * 0.75 + c2 * 0.5625 + c3 * 0.421875));
      if (p25 > peak) peak = p25;
      if (p50 > peak) peak = p50;
      if (p75 > peak) peak = p75;
    }
    return peak;
  }

  // ITU-R BS.1770-4 Gated Integrated Loudness (LUFS)
  function computeGatedIntegratedLufs(blocks400ms) {
    if (!blocks400ms || !blocks400ms.length) return null;
    let sumAbs = 0;
    let countAbs = 0;
    for (let i = 0; i < blocks400ms.length; i++) {
      if (blocks400ms[i] > ABS_GATE_POWER) {
        sumAbs += blocks400ms[i];
        countAbs += 1;
      }
    }
    if (countAbs === 0) return null;

    const relGatePower = (sumAbs / countAbs) * INT_REL_FACTOR;
    let sumRel = 0;
    let countRel = 0;
    for (let i = 0; i < blocks400ms.length; i++) {
      if (blocks400ms[i] > relGatePower) {
        sumRel += blocks400ms[i];
        countRel += 1;
      }
    }
    if (countRel === 0) return null;
    return -0.691 + 10 * Math.log10(sumRel / countRel);
  }

  // EBU Tech 3342 Loudness Range (LRA in LU) from 3-second Short-Term power blocks
  function computeLraLu(blocks3s) {
    if (!blocks3s || blocks3s.length < 2) return null;
    let sumAbs = 0;
    let countAbs = 0;
    for (let i = 0; i < blocks3s.length; i++) {
      if (blocks3s[i] > ABS_GATE_POWER) {
        sumAbs += blocks3s[i];
        countAbs += 1;
      }
    }
    if (countAbs < 2) return null;

    const relGatePower = (sumAbs / countAbs) * LRA_REL_FACTOR;
    const gatedLufs = [];
    for (let i = 0; i < blocks3s.length; i++) {
      if (blocks3s[i] > relGatePower) {
        gatedLufs.push(-0.691 + 10 * Math.log10(blocks3s[i]));
      }
    }
    if (gatedLufs.length < 2) return null;
    gatedLufs.sort((a, b) => a - b);
    const p10 = gatedLufs[Math.floor((gatedLufs.length - 1) * 0.1)];
    const p95 = gatedLufs[Math.floor((gatedLufs.length - 1) * 0.95)];
    return Math.max(0, p95 - p10);
  }

  // Live EBU R128 Tracker (Momentary 400ms, Short-Term 3s, Integrated, LRA, Max True Peak, PLR)
  class EbuR128Tracker {
    constructor(tickMs = 30) {
      this.tickMs = Math.max(10, tickMs);
      this.reset();
    }

    reset() {
      this.momWindow = [];
      this.stWindow = [];
      this.gated400Blocks = [];
      this.gated3sBlocks = [];
      this.hopAccumMs = 0;
      this.maxTruePeakDbtp = -140;
      this.momentaryLufs = null;
      this.shortTermLufs = null;
      this.maxShortTermLufs = null;
      this.integratedLufs = null;
      this.lraLu = null;
      this.plrDb = null;
    }

    pushFrame(kBufL, kBufR, frameTruePeakDbtp) {
      if (frameTruePeakDbtp > this.maxTruePeakDbtp) {
        this.maxTruePeakDbtp = frameTruePeakDbtp;
      }

      if (!kBufL || !kBufR || !kBufL.length) {
        return this.getMetrics();
      }

      let kSumL = 0;
      let kSumR = 0;
      const kn = kBufL.length;
      for (let i = 0; i < kn; i++) {
        kSumL += kBufL[i] * kBufL[i];
        kSumR += kBufR[i] * kBufR[i];
      }
      const zFrame = kSumL / kn + kSumR / kn;

      // 400 ms Momentary window
      const maxMomFrames = Math.max(1, Math.round(400 / this.tickMs));
      this.momWindow.push(zFrame);
      if (this.momWindow.length > maxMomFrames) this.momWindow.shift();

      let momSum = 0;
      for (let i = 0; i < this.momWindow.length; i++) momSum += this.momWindow[i];
      const z400 = momSum / this.momWindow.length;
      this.momentaryLufs = z400 > 1e-10 ? -0.691 + 10 * Math.log10(z400) : null;

      // 3.0 s Short-Term window
      const maxStFrames = Math.max(2, Math.round(3000 / this.tickMs));
      this.stWindow.push(zFrame);
      if (this.stWindow.length > maxStFrames) this.stWindow.shift();

      let stSum = 0;
      for (let i = 0; i < this.stWindow.length; i++) stSum += this.stWindow[i];
      const z3s = stSum / this.stWindow.length;
      if (z3s > 1e-10) {
        const stDb = -0.691 + 10 * Math.log10(z3s);
        this.shortTermLufs = stDb;
        if (this.stWindow.length >= Math.min(8, maxStFrames)) {
          if (this.maxShortTermLufs === null || stDb > this.maxShortTermLufs) {
            this.maxShortTermLufs = stDb;
          }
        }
      } else {
        this.shortTermLufs = null;
      }

      // Sample gated blocks at 100 ms hop rate (10 Hz)
      this.hopAccumMs += this.tickMs;
      if (this.hopAccumMs >= 100) {
        this.hopAccumMs %= 100;
        if (this.momWindow.length >= Math.min(3, maxMomFrames)) {
          this.gated400Blocks.push(z400);
          if (this.gated400Blocks.length > 6000) this.gated400Blocks.shift();
          this.integratedLufs = computeGatedIntegratedLufs(this.gated400Blocks);
        }
        if (this.stWindow.length >= Math.max(4, Math.floor(maxStFrames * 0.6))) {
          this.gated3sBlocks.push(z3s);
          if (this.gated3sBlocks.length > 6000) this.gated3sBlocks.shift();
          this.lraLu = computeLraLu(this.gated3sBlocks);
        }
      }

      if (this.integratedLufs !== null && this.maxTruePeakDbtp > -90) {
        this.plrDb = Math.max(0, this.maxTruePeakDbtp - this.integratedLufs);
      } else {
        this.plrDb = null;
      }

      return this.getMetrics();
    }

    getMetrics() {
      const r1 = (v) => (v !== null && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
      return {
        momentaryLufs: r1(this.momentaryLufs),
        shortTermLufs: r1(this.shortTermLufs),
        maxShortTermLufs: r1(this.maxShortTermLufs),
        integratedLufs: r1(this.integratedLufs),
        lraLu: r1(this.lraLu),
        plrDb: r1(this.plrDb),
        maxTruePeakDbtp: this.maxTruePeakDbtp > -135 ? r1(this.maxTruePeakDbtp) : -140,
      };
    }
  }

  function detectCutoffHz(holdArr, sr, fftSz = DEFAULT_FFT_SIZE) {
    const binHz = sr / fftSz;
    const nyquist = sr / 2;

    const midStart = Math.min(holdArr.length - 1, Math.floor(2000 / binHz));
    const midEnd = Math.min(holdArr.length - 1, Math.max(midStart, Math.floor(8000 / binHz)));
    const midVals = [];
    for (let i = midStart; i <= midEnd; i++) {
      midVals.push(holdArr[i]);
    }
    const refDb = percentile(midVals, 0.8);
    if (refDb < -72) return { cutoffHz: null, refDb, isBrickwall: false };

    let noiseFloorDb = -104;
    const nfLow = Math.max(nyquist - 1500, 22500);
    if (nyquist >= 23500 && nfLow < nyquist - 50) {
      const nfStart = Math.min(holdArr.length - 1, Math.floor(nfLow / binHz));
      const nfEnd = Math.min(holdArr.length - 1, Math.max(nfStart, Math.floor((nyquist - 40) / binHz)));
      const nfVals = [];
      for (let i = nfStart; i <= nfEnd; i++) {
        nfVals.push(holdArr[i]);
      }
      if (nfVals.length > 0) {
        noiseFloorDb = Math.max(-118, Math.min(-98, percentile(nfVals, 0.1)));
      }
    }

    const floorThreshold = noiseFloorDb + 5.0;
    const threshold = Math.max(refDb - 64, floorThreshold);

    const stepHz = Math.max(nyquist > 30000 ? 400 : 150, Math.ceil(binHz));
    const bands = [];

    for (let f = 8000; f <= nyquist - stepHz; f += stepHz) {
      const bStart = Math.min(holdArr.length - 1, Math.floor(f / binHz));
      const bEnd = Math.min(holdArr.length - 1, Math.max(bStart, Math.floor((f + stepHz) / binHz)));
      const slice = [];
      for (let i = bStart; i <= bEnd; i++) {
        slice.push(holdArr[i]);
      }
      bands.push({ freq: f + stepHz / 2, db: percentile(slice, 0.8) });
    }

    for (let i = bands.length - 1; i >= 1; i--) {
      if (bands[i].db > threshold && bands[i - 1].db > threshold) {
        const cutoffHz = Math.round(bands[i].freq);
        const belowIdx = Math.max(0, i - 3);
        const aboveIdx = Math.min(bands.length - 1, i + 3);
        const dropDb = bands[belowIdx].db - bands[aboveIdx].db;
        const isBrickwall = dropDb >= 26;
        return { cutoffHz, refDb, isBrickwall };
      }
    }

    return { cutoffHz: 8000, refDb, isBrickwall: true };
  }

  function downsampleForCanvas(arr, outCount) {
    const out = new Array(outCount);
    const binCount = arr.length;
    const step = binCount / outCount;

    for (let i = 0; i < outCount; i++) {
      const start = Math.floor(i * step);
      const end = Math.min(binCount, Math.max(start + 1, Math.floor((i + 1) * step)));
      let maxVal = -140;
      for (let j = start; j < end; j++) {
        if (arr[j] > maxVal) maxVal = arr[j];
      }
      out[i] = Math.round(maxVal * 10) / 10;
    }
    return out;
  }

  function computeLog31Bins(arr, sr, fftSz = DEFAULT_FFT_SIZE) {
    const binHz = sr / fftSz;
    const maxIdx = arr.length - 1;
    const halfStep = Math.pow(2, 1 / 6);
    const out = new Array(ISO_31_BANDS.length);

    for (let i = 0; i < ISO_31_BANDS.length; i++) {
      const fc = ISO_31_BANDS[i];
      const fLow = fc / halfStep;
      const fHigh = fc * halfStep;
      const bStart = Math.max(1, Math.min(maxIdx, Math.floor(fLow / binHz)));
      const bEnd = Math.max(bStart, Math.min(maxIdx, Math.ceil(fHigh / binHz)));

      let maxVal = -140;
      for (let b = bStart; b <= bEnd; b++) {
        if (arr[b] > maxVal) maxVal = arr[b];
      }
      out[i] = Math.round(maxVal * 10) / 10;
    }
    return out;
  }

  function resampleMaxHold(oldHold, oldFftSize, newBins, newFftSize) {
    const next = new Float32Array(newBins).fill(-140);
    if (!oldHold || !oldHold.length) return next;
    const oldLen = oldHold.length;
    const gainAdjust = newFftSize > oldFftSize ? 10 * Math.log10(oldFftSize / newFftSize) : 0;

    for (let i = 0; i < newBins; i++) {
      const start = Math.floor((i * oldLen) / newBins);
      const end = Math.min(oldLen, Math.max(start + 1, Math.ceil(((i + 1) * oldLen) / newBins)));
      let peak = -140;
      for (let j = start; j < end; j++) {
        if (oldHold[j] > peak) peak = oldHold[j];
      }
      next[i] = peak > -135 ? Math.max(-140, peak + gainAdjust) : -140;
    }
    return next;
  }

  // Dynamic cached Radix-2 FFT tables
  const fftTableCache = new Map();

  function getFftTables(n) {
    let tbl = fftTableCache.get(n);
    if (tbl) return tbl;

    const bitRev = new Uint32Array(n);
    const hann = new Float32Array(n);
    const half = n >> 1;
    const cos = new Float32Array(half);
    const sin = new Float32Array(half);
    const bits = Math.round(Math.log2(n));

    for (let i = 0; i < n; i++) {
      let x = i;
      let y = 0;
      for (let b = 0; b < bits; b++) {
        y = (y << 1) | (x & 1);
        x >>= 1;
      }
      bitRev[i] = y;
      hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
    }
    for (let k = 0; k < half; k++) {
      const angle = (-2 * Math.PI * k) / n;
      cos[k] = Math.cos(angle);
      sin[k] = Math.sin(angle);
    }

    tbl = { bitRev, hann, cos, sin };
    fftTableCache.set(n, tbl);
    return tbl;
  }

  function runRadix2Fft(re, im, n, tables) {
    const { bitRev, cos, sin } = tables;
    for (let i = 0; i < n; i++) {
      const j = bitRev[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }

    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        let tableIdx = 0;
        for (let j = i; j < i + half; j++) {
          const wr = cos[tableIdx];
          const wi = sin[tableIdx];
          tableIdx += step;

          const k = j + half;
          const tRe = wr * re[k] - wi * im[k];
          const tIm = wr * im[k] + wi * re[k];
          re[k] = re[j] - tRe;
          im[k] = im[j] - tIm;
          re[j] += tRe;
          im[j] += tIm;
        }
      }
    }
  }

  function makeHighShelfCoeffs(sr, f0, gainDb, Q) {
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * f0) / sr;
    const cosw = Math.cos(w0);
    const sinw = Math.sin(w0);
    const alpha = sinw / (2 * Q);
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;

    const b0 = A * (A + 1 + (A - 1) * cosw + twoSqrtAAlpha);
    const b1 = -2 * A * (A - 1 + (A + 1) * cosw);
    const b2 = A * (A + 1 + (A - 1) * cosw - twoSqrtAAlpha);
    const a0 = A + 1 - (A - 1) * cosw + twoSqrtAAlpha;
    const a1 = 2 * (A - 1 - (A + 1) * cosw);
    const a2 = A + 1 - (A - 1) * cosw - twoSqrtAAlpha;

    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }

  function makeHighPassCoeffs(sr, f0, Q) {
    const w0 = (2 * Math.PI * f0) / sr;
    const cosw = Math.cos(w0);
    const sinw = Math.sin(w0);
    const alpha = sinw / (2 * Q);

    const b0 = (1 + cosw) / 2;
    const b1 = -(1 + cosw);
    const b2 = (1 + cosw) / 2;
    const a0 = 1 + alpha;
    const a1 = -2 * cosw;
    const a2 = 1 - alpha;

    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }

  function applyBiquadInPlace(arr, c) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const { b0, b1, b2, a1, a2 } = c;
    for (let i = 0; i < arr.length; i++) {
      const x0 = arr[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = x0;
      y2 = y1;
      y1 = y0;
      arr[i] = y0;
    }
  }

  async function decodeAtNativeSampleRate(arrayBuffer, nativeSampleRate) {
    const preferredSr =
      nativeSampleRate >= 8000 && nativeSampleRate <= 192000 ? nativeSampleRate : 48000;

    try {
      const offCtx = new OfflineAudioContext(2, 1, preferredSr);
      return await offCtx.decodeAudioData(arrayBuffer.slice(0));
    } catch {
      const fallbackCtx = new OfflineAudioContext(2, 1, 48000);
      return await fallbackCtx.decodeAudioData(arrayBuffer.slice(0));
    }
  }

  // Full offline analysis for both file:// Scan Full and Drag & Drop local files
  async function analyzeAudioArrayBuffer(arrayBuffer, options = {}) {
    const t0 = performance.now();
    const fileName = options.fileName || "";
    const fileBytes = arrayBuffer.byteLength;
    const scanFftSize = sanitizeFftSize(options.fftSize || DEFAULT_FFT_SIZE);
    const fftTables = getFftTables(scanFftSize);

    const parsedHeader = parseAudioHeader(arrayBuffer, fileName);
    const nativeSampleRate = options.nativeSampleRate || parsedHeader.sampleRate || 0;
    const audioBuffer = await decodeAtNativeSampleRate(arrayBuffer, nativeSampleRate);

    const sr = audioBuffer.sampleRate;
    const duration = audioBuffer.duration;
    const len = audioBuffer.length;
    const chL = audioBuffer.getChannelData(0);
    const chR = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : chL;

    // Pass 1: Stereo Peaks, RMS, 4x True Peak, Phase Correlation
    let sumSqL = 0;
    let sumSqR = 0;
    let sumLR = 0;
    let peakL = 0;
    let peakR = 0;

    for (let i = 0; i < len; i++) {
      const l = chL[i];
      const r = chR[i];
      const al = l < 0 ? -l : l;
      const ar = r < 0 ? -r : r;
      if (al > peakL) peakL = al;
      if (ar > peakR) peakR = ar;
      sumSqL += l * l;
      sumSqR += r * r;
      sumLR += l * r;
    }

    const tpAbs = Math.max(estimateTruePeakAbs(chL), estimateTruePeakAbs(chR));
    const rmsL = Math.sqrt(sumSqL / len);
    const rmsR = Math.sqrt(sumSqR / len);
    const peakMono = Math.max(peakL, peakR);
    const rmsMono = Math.sqrt((sumSqL + sumSqR) / (2 * len));

    const peakLDbfs = peakL > 1e-7 ? 20 * Math.log10(peakL) : -140;
    const peakRDbfs = peakR > 1e-7 ? 20 * Math.log10(peakR) : -140;
    const rmsLDbfs = rmsL > 1e-7 ? 20 * Math.log10(rmsL) : -140;
    const rmsRDbfs = rmsR > 1e-7 ? 20 * Math.log10(rmsR) : -140;
    const peakDbfs = peakMono > 1e-7 ? 20 * Math.log10(peakMono) : -140;
    const rmsDbfs = rmsMono > 1e-7 ? 20 * Math.log10(rmsMono) : -140;
    const truePeakDbtp = tpAbs > 1e-7 ? 20 * Math.log10(tpAbs) : -140;
    const crestDb = rmsDbfs > -80 ? Math.max(0, peakDbfs - rmsDbfs) : null;
    const denom = Math.sqrt(sumSqL * sumSqR);
    const phaseCorr = denom > 1e-9 ? Math.max(-1, Math.min(1, sumLR / denom)) : null;

    // Zero-Pad Bit-Depth check
    const bitCheck = analyzeBitDepthFromDecoded(chL, chR, parsedHeader, sr);

    // K-Weighting pass for EBU R128: Integrated, Max Momentary, Max Short-Term, LRA & PLR
    const kL = new Float32Array(chL);
    const kR = new Float32Array(chR);
    const shelfC = makeHighShelfCoeffs(sr, 1681.974, 3.9998, 0.7071);
    const hpC = makeHighPassCoeffs(sr, 38.135, 0.5003);
    applyBiquadInPlace(kL, shelfC);
    applyBiquadInPlace(kL, hpC);
    applyBiquadInPlace(kR, shelfC);
    applyBiquadInPlace(kR, hpC);

    const hop = Math.max(1, Math.round(sr * 0.1)); // 100 ms hop
    const numHops = Math.floor(len / hop);
    const hopPowers = new Float64Array(numHops);
    for (let h = 0; h < numHops; h++) {
      const start = h * hop;
      const end = start + hop;
      let sL = 0;
      let sR = 0;
      for (let i = start; i < end; i++) {
        sL += kL[i] * kL[i];
        sR += kR[i] * kR[i];
      }
      hopPowers[h] = (sL + sR) / hop;
    }

    // 400 ms blocks (4 hops) -> Integrated LUFS & Max Momentary
    const blocks400 = [];
    let maxMomPower = 0;
    for (let h = 0; h <= numHops - 4; h++) {
      const z400 = (hopPowers[h] + hopPowers[h + 1] + hopPowers[h + 2] + hopPowers[h + 3]) * 0.25;
      blocks400.push(z400);
      if (z400 > maxMomPower) maxMomPower = z400;
    }
    const integratedLufs = computeGatedIntegratedLufs(blocks400);
    const maxMomentaryLufs = maxMomPower > 1e-10 ? -0.691 + 10 * Math.log10(maxMomPower) : null;

    // 3.0 s blocks (30 hops) -> LRA (EBU Tech 3342) & Max Short-Term
    const blocks3s = [];
    let maxStPower = 0;
    if (numHops >= 30) {
      let winSum = 0;
      for (let h = 0; h < 30; h++) winSum += hopPowers[h];
      for (let h = 0; h <= numHops - 30; h++) {
        const z3s = winSum / 30;
        blocks3s.push(z3s);
        if (z3s > maxStPower) maxStPower = z3s;
        if (h + 30 < numHops) {
          winSum += hopPowers[h + 30] - hopPowers[h];
        }
      }
    }
    const lraLu = computeLraLu(blocks3s);
    const maxShortTermLufs = maxStPower > 1e-10 ? -0.691 + 10 * Math.log10(maxStPower) : null;
    const plrDb =
      integratedLufs !== null && truePeakDbtp > -90
        ? Math.max(0, truePeakDbtp - integratedLufs)
        : null;

    // Pass 2: 540-column x 204-bin Full-Track FFT Spectrogram + Max-Hold + Average Spectrum
    const NUM_COLS = 540;
    const WF_BINS = 204;
    const SPECTRUM_BINS = 128;
    const binCount = scanFftSize >> 1;
    const fullMaxHold = new Float32Array(binCount).fill(-140);
    const fullAvgAccum = new Float64Array(binCount);
    let activeSlices = 0;

    const re = new Float32Array(scanFftSize);
    const im = new Float32Array(scanFftSize);
    const sliceDb = new Float32Array(binCount);
    const wfCols = new Array(NUM_COLS);
    const invN = 1 / scanFftSize;
    const hann = fftTables.hann;
    const binHz = sr / scanFftSize;
    const midStart = Math.min(binCount - 1, Math.floor(300 / binHz));
    const midEnd = Math.min(binCount - 1, Math.max(midStart, Math.floor(5000 / binHz)));

    for (let c = 0; c < NUM_COLS; c++) {
      const center = Math.floor(((c + 0.5) / NUM_COLS) * Math.max(1, len - scanFftSize));
      const offset = Math.max(0, Math.min(Math.max(0, len - scanFftSize), center));

      for (let i = 0; i < scanFftSize; i++) {
        const idx = offset + i;
        const sample = idx < len ? 0.5 * (chL[idx] + chR[idx]) : 0;
        re[i] = sample * hann[i];
        im[i] = 0;
      }

      runRadix2Fft(re, im, scanFftSize, fftTables);

      let sliceMidPeak = -160;
      for (let b = 0; b < binCount; b++) {
        const mag = Math.sqrt(re[b] * re[b] + im[b] * im[b]) * invN;
        const db = mag > 1e-7 ? 20 * Math.log10(mag) : -140;
        sliceDb[b] = db;
        if (b >= midStart && b <= midEnd && db > sliceMidPeak) {
          sliceMidPeak = db;
        }
      }

      if (sliceMidPeak > -64) {
        activeSlices += 1;
        for (let b = 0; b < binCount; b++) {
          if (sliceDb[b] > fullMaxHold[b]) fullMaxHold[b] = sliceDb[b];
          fullAvgAccum[b] += sliceDb[b];
        }
      }

      wfCols[c] = downsampleForCanvas(sliceDb, WF_BINS);
    }

    const fullAvgSpec = new Float32Array(binCount);
    if (activeSlices > 0) {
      for (let b = 0; b < binCount; b++) {
        fullAvgSpec[b] = fullAvgAccum[b] / activeSlices;
      }
    } else {
      fullAvgSpec.fill(-140);
    }

    const cutoffRes = detectCutoffHz(fullMaxHold, sr, scanFftSize);
    const scanMs = Math.round(performance.now() - t0);
    const avgKbps = duration > 0.2 ? Math.round((fileBytes * 8) / duration / 1000) : 0;
    const r1 = (v) => (v !== null && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

    return {
      ok: true,
      fullScan: true,
      tabId: options.tabId ?? null,
      fileName,
      fileBytes,
      avgKbps,
      codec: parsedHeader.codec,
      nativeSampleRate: parsedHeader.sampleRate || sr,
      nativeBitDepth: bitCheck.declaredBitDepth || parsedHeader.bitDepth || 0,
      effectiveBitDepth: bitCheck.effectiveBitDepth || 0,
      isZeroPadded: Boolean(bitCheck.isZeroPadded),
      bitDepthSource: bitCheck.bitDepthSource || "",
      nativeChannels: parsedHeader.channels || audioBuffer.numberOfChannels,
      nativeMd5: parsedHeader.md5 || "",
      fftSize: scanFftSize,
      sampleRate: sr,
      nyquist: sr / 2,
      duration: Number(duration.toFixed(2)),
      activeSeconds: Number(duration.toFixed(1)),
      scanMs,
      cutoffHz: cutoffRes.cutoffHz,
      isBrickwall: cutoffRes.isBrickwall,
      liveBins: downsampleForCanvas(fullAvgSpec, SPECTRUM_BINS),
      maxBins: downsampleForCanvas(fullMaxHold, SPECTRUM_BINS),
      logLiveBins: computeLog31Bins(fullAvgSpec, sr, scanFftSize),
      logMaxBins: computeLog31Bins(fullMaxHold, sr, scanFftSize),
      wfCols,
      peakDbfs: r1(peakDbfs),
      rmsDbfs: r1(rmsDbfs),
      peakLDbfs: r1(peakLDbfs),
      peakRDbfs: r1(peakRDbfs),
      rmsLDbfs: r1(rmsLDbfs),
      rmsRDbfs: r1(rmsRDbfs),
      truePeakDbtp: r1(truePeakDbtp),
      maxTruePeakDbtp: r1(truePeakDbtp),
      crestDb: r1(crestDb),
      phaseCorr: phaseCorr !== null ? Math.round(phaseCorr * 100) / 100 : null,
      momentaryLufs: r1(maxMomentaryLufs ?? integratedLufs),
      shortTermLufs: r1(maxShortTermLufs ?? integratedLufs),
      maxShortTermLufs: r1(maxShortTermLufs),
      integratedLufs: r1(integratedLufs),
      lraLu: r1(lraLu),
      plrDb: r1(plrDb),
    };
  }

  globalThis.AudioAnalyzer = {
    DEFAULT_FFT_SIZE,
    VALID_FFT_SIZES,
    ISO_31_BANDS,
    sanitizeFftSize,
    percentile,
    inferCodecFromName,
    parseAudioHeader,
    analyzeBitDepthFromDecoded,
    estimateTruePeakAbs,
    computeGatedIntegratedLufs,
    computeLraLu,
    EbuR128Tracker,
    detectCutoffHz,
    downsampleForCanvas,
    computeLog31Bins,
    resampleMaxHold,
    analyzeAudioArrayBuffer,
  };
})();
