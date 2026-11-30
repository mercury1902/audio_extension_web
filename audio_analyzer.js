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

  const PREFS_STORAGE_KEY = "abp_user_prefs_v1";
  const DEFAULT_PREFS = {
    fftSize: DEFAULT_FFT_SIZE,
    wfPaletteName: "inferno",
    wfMinDb: -105,
    spectrumScale: "lin",
    channelMode: "lr",
    onlyAudible: false,
  };

  const VALID_PALETTES = new Set(["inferno", "foobar", "spek", "viridis", "mono"]);
  const VALID_FLOORS = new Set([-90, -105, -120]);
  const VALID_CHANNEL_MODES = new Set(["lr", "mid", "side"]);
  const utf8Decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;

  function sanitizeFftSize(val) {
    const n = Number(val);
    return VALID_FFT_SIZES.has(n) ? n : DEFAULT_FFT_SIZE;
  }

  function sanitizeChannelMode(val) {
    const m = String(val || "").toLowerCase();
    return VALID_CHANNEL_MODES.has(m) ? m : "lr";
  }

  function sanitizePrefs(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
      fftSize: sanitizeFftSize(src.fftSize),
      wfPaletteName: VALID_PALETTES.has(src.wfPaletteName) ? src.wfPaletteName : "inferno",
      wfMinDb: VALID_FLOORS.has(Number(src.wfMinDb)) ? Number(src.wfMinDb) : -105,
      spectrumScale: src.spectrumScale === "log" ? "log" : "lin",
      channelMode: sanitizeChannelMode(src.channelMode),
      onlyAudible: Boolean(src.onlyAudible),
    };
  }

  async function loadPrefs() {
    try {
      if (typeof chrome !== "undefined" && chrome.storage?.local) {
        const res = await chrome.storage.local.get(PREFS_STORAGE_KEY);
        return sanitizePrefs(res?.[PREFS_STORAGE_KEY]);
      }
    } catch {
      // Ignore storage read failures
    }
    return { ...DEFAULT_PREFS };
  }

  function savePrefs(partial) {
    try {
      if (typeof chrome !== "undefined" && chrome.storage?.local) {
        chrome.storage.local.get(PREFS_STORAGE_KEY, (res) => {
          const merged = sanitizePrefs({ ...(res?.[PREFS_STORAGE_KEY] || {}), ...partial });
          chrome.storage.local.set({ [PREFS_STORAGE_KEY]: merged });
        });
      }
    } catch {
      // Ignore storage write failures
    }
  }

  function percentile(arr, p) {
    if (!arr || !arr.length) return -140;
    const sorted = Array.from(arr).sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
    return sorted[idx];
  }

  const latin1Decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("iso-8859-1") : null;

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

  function readUtf8(view, offset, len) {
    const safeLen = Math.max(0, Math.min(len, view.byteLength - offset));
    if (safeLen <= 0) return "";
    if (utf8Decoder) {
      return utf8Decoder.decode(new Uint8Array(view.buffer, view.byteOffset + offset, safeLen));
    }
    return readAscii(view, offset, safeLen);
  }

  function readLatin1(view, offset, len) {
    const safeLen = Math.max(0, Math.min(len, view.byteLength - offset));
    if (safeLen <= 0) return "";
    if (latin1Decoder) {
      return latin1Decoder.decode(new Uint8Array(view.buffer, view.byteOffset + offset, safeLen));
    }
    return readAscii(view, offset, safeLen);
  }

  function readUtf16(view, offset, len, forceBe = false) {
    const safeLen = Math.max(0, Math.min(len, view.byteLength - offset));
    if (safeLen < 2) return "";
    let pos = offset;
    let end = offset + safeLen;
    let littleEndian = !forceBe;
    if (!forceBe && safeLen >= 2) {
      const b0 = view.getUint8(pos);
      const b1 = view.getUint8(pos + 1);
      if (b0 === 0xff && b1 === 0xfe) {
        littleEndian = true;
        pos += 2;
      } else if (b0 === 0xfe && b1 === 0xff) {
        littleEndian = false;
        pos += 2;
      }
    }
    let out = "";
    for (let i = pos; i + 1 < end; i += 2) {
      const code = view.getUint16(i, littleEndian);
      if (code === 0) break;
      out += String.fromCharCode(code);
    }
    return out;
  }

  function findAscii(bytes, needle, start = 0, limit = bytes.length) {
    const nLen = needle.length;
    const end = Math.min(bytes.length, limit) - nLen;
    if (nLen === 0 || end < start) return -1;
    const first = needle.charCodeAt(0);
    for (let i = start; i <= end; i++) {
      if (bytes[i] !== first) continue;
      let ok = true;
      for (let j = 1; j < nLen; j++) {
        if (bytes[i + j] !== needle.charCodeAt(j)) {
          ok = false;
          break;
        }
      }
      if (ok) return i;
    }
    return -1;
  }

  function extractUrlExtension(rawUrl) {
    if (!rawUrl) return "";
    let path = String(rawUrl);
    try {
      path = new URL(rawUrl).pathname;
    } catch {
      path = path.split("?")[0].split("#")[0];
    }
    const base = path.split("/").pop() || "";
    const dot = base.lastIndexOf(".");
    if (dot <= 0) return "";
    return base.slice(dot + 1).toLowerCase();
  }

  function inferCodecFromName(name) {
    const ext = extractUrlExtension(name);
    if (ext === "flac") return "FLAC";
    if (ext === "wav" || ext === "wave") return "WAV";
    if (ext === "opus") return "Opus";
    if (ext === "ogg" || ext === "oga") return "Vorbis";
    if (ext === "webm" || ext === "weba") return "Opus";
    if (ext === "mka") return "Audio";
    if (ext === "mp3") return "MP3";
    if (ext === "m4a" || ext === "aac") return "AAC";
    if (ext === "alac") return "ALAC";
    if (ext === "aiff" || ext === "aif" || ext === "aifc") return "AIFF";
    if (ext === "m3u8") return "HLS";
    return "Audio";
  }

  function shortenVendor(vendor) {
    const v = String(vendor || "").trim();
    if (!v) return "";
    return v.replace(/^reference\s+/i, "");
  }

  function parseVorbisCommentBlock(view, blockOffset, blockLen) {
    const blockEnd = Math.min(view.byteLength, blockOffset + blockLen);
    let pos = blockOffset;
    if (pos + 4 > blockEnd) return null;

    const vendorLen = view.getUint32(pos, true);
    pos += 4;
    if (vendorLen > blockEnd - pos) return null;
    const vendor = readUtf8(view, pos, vendorLen).trim();
    pos += vendorLen;

    let tagTitle = "";
    let tagArtist = "";
    let tagAlbum = "";
    let tagEncoder = "";

    if (pos + 4 <= blockEnd) {
      const count = Math.min(view.getUint32(pos, true), 512);
      pos += 4;
      for (let i = 0; i < count && pos + 4 <= blockEnd; i++) {
        const entryLen = view.getUint32(pos, true);
        pos += 4;
        if (entryLen > blockEnd - pos) break;
        const entry = readUtf8(view, pos, entryLen);
        pos += entryLen;
        const eqIdx = entry.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = entry.slice(0, eqIdx).trim().toUpperCase();
        const val = entry.slice(eqIdx + 1).trim();
        if (!val) continue;
        if (key === "TITLE" && !tagTitle) tagTitle = val;
        else if ((key === "ARTIST" || key === "ALBUMARTIST") && !tagArtist) tagArtist = val;
        else if (key === "ALBUM" && !tagAlbum) tagAlbum = val;
        else if (key === "ENCODER" && !tagEncoder) tagEncoder = val;
      }
    }

    return {
      vendor: vendor || tagEncoder || "",
      tagTitle,
      tagArtist,
      tagAlbum,
    };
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

  // Helper: Parse Ogg container pages (OpusHead + OpusTags, Vorbis, Ogg FLAC)
  function parseOggHeader(view, empty) {
    const packets = [];
    let pos = 0;
    let pagesRead = 0;

    while (pos + 27 <= view.byteLength && pagesRead < 8 && packets.length < 3) {
      if (readAscii(view, pos, 4) !== "OggS") break;
      const segCount = view.getUint8(pos + 26);
      if (pos + 27 + segCount > view.byteLength) break;

      let dataPos = pos + 27 + segCount;
      let curLen = 0;
      let pktStart = dataPos;

      for (let s = 0; s < segCount; s++) {
        const lacing = view.getUint8(pos + 27 + s);
        curLen += lacing;
        if (lacing < 255) {
          if (pktStart + curLen <= view.byteLength && curLen > 0) {
            packets.push({ offset: pktStart, length: curLen });
          }
          pktStart += curLen;
          curLen = 0;
        }
      }
      if (curLen > 0 && pktStart + curLen <= view.byteLength) {
        packets.push({ offset: pktStart, length: curLen });
      }

      let pagePayload = 0;
      for (let s = 0; s < segCount; s++) pagePayload += view.getUint8(pos + 27 + s);
      pos = pos + 27 + segCount + pagePayload;
      pagesRead += 1;
    }

    if (!packets.length) return null;
    const p0 = packets[0];

    // Ogg Opus: "OpusHead"
    if (p0.length >= 19 && readAscii(view, p0.offset, 8) === "OpusHead") {
      const channels = view.getUint8(p0.offset + 9);
      const origSr = view.getUint32(p0.offset + 12, true);
      const out = {
        ...empty,
        codec: "Opus",
        codecVerified: true,
        container: "Ogg",
        sampleRate: 48000,
        origSampleRate: origSr > 0 ? origSr : 48000,
        channels: channels > 0 ? channels : 2,
      };
      if (packets.length >= 2) {
        const p1 = packets[1];
        if (p1.length > 12 && readAscii(view, p1.offset, 8) === "OpusTags") {
          const vc = parseVorbisCommentBlock(view, p1.offset + 8, p1.length - 8);
          if (vc) {
            out.vendor = vc.vendor;
            out.tagTitle = vc.tagTitle;
            out.tagArtist = vc.tagArtist;
            out.tagAlbum = vc.tagAlbum;
          }
        }
      }
      return out;
    }

    // Ogg Vorbis: "\x01vorbis"
    if (
      p0.length >= 28 &&
      view.getUint8(p0.offset) === 0x01 &&
      readAscii(view, p0.offset + 1, 6) === "vorbis"
    ) {
      const channels = view.getUint8(p0.offset + 11);
      const sampleRate = view.getUint32(p0.offset + 12, true);
      const out = {
        ...empty,
        codec: "Vorbis",
        codecVerified: true,
        container: "Ogg",
        sampleRate: sampleRate > 0 ? sampleRate : 0,
        channels: channels > 0 ? channels : 2,
      };
      if (packets.length >= 2) {
        const p1 = packets[1];
        if (
          p1.length > 11 &&
          view.getUint8(p1.offset) === 0x03 &&
          readAscii(view, p1.offset + 1, 6) === "vorbis"
        ) {
          const vc = parseVorbisCommentBlock(view, p1.offset + 7, p1.length - 7);
          if (vc) {
            out.vendor = vc.vendor;
            out.tagTitle = vc.tagTitle;
            out.tagArtist = vc.tagArtist;
            out.tagAlbum = vc.tagAlbum;
          }
        }
      }
      return out;
    }

    // Ogg FLAC: "\x7fFLAC"
    if (
      p0.length >= 51 &&
      view.getUint8(p0.offset) === 0x7f &&
      readAscii(view, p0.offset + 1, 4) === "FLAC" &&
      readAscii(view, p0.offset + 9, 4) === "fLaC"
    ) {
      const siOff = p0.offset + 17;
      const b10 = view.getUint8(siOff + 10);
      const b11 = view.getUint8(siOff + 11);
      const b12 = view.getUint8(siOff + 12);
      const b13 = view.getUint8(siOff + 13);
      return {
        ...empty,
        codec: "FLAC",
        codecVerified: true,
        container: "Ogg",
        sampleRate: (b10 << 12) | (b11 << 4) | (b12 >> 4),
        channels: ((b12 >> 1) & 0x07) + 1,
        bitDepth: (((b12 & 0x01) << 4) | (b13 >> 4)) + 1,
      };
    }

    return null;
  }

  // Helper: Parse WebM / Matroska (EBML 0x1A45DFA3) CodecID + WritingApp
  function parseEbmlHeader(view, bytes, empty) {
    const scanLimit = Math.min(bytes.length, 65536);
    const codecMap = [
      ["A_OPUS", "Opus", 48000],
      ["A_VORBIS", "Vorbis", 0],
      ["A_FLAC", "FLAC", 0],
      ["A_ALAC", "ALAC", 0],
      ["A_AAC", "AAC", 0],
      ["A_MPEG/L3", "MP3", 0],
      ["A_AC3", "Dolby Digital", 0],
      ["A_EAC3", "Dolby Digital+", 0],
      ["A_PCM", "WAV", 0],
    ];

    let codec = "";
    let sampleRate = 0;
    for (const [idStr, name, defaultSr] of codecMap) {
      if (findAscii(bytes, idStr, 0, scanLimit) !== -1) {
        codec = name;
        sampleRate = defaultSr;
        break;
      }
    }
    if (!codec) return null;

    let vendor = "";
    // Scan for EBML WritingApp (0x57 0x41) or MuxingApp (0x4D 0x80)
    for (const [b0, b1] of [[0x57, 0x41], [0x4d, 0x80]]) {
      for (let i = 4; i < scanLimit - 4; i++) {
        if (bytes[i] === b0 && bytes[i + 1] === b1) {
          const szByte = bytes[i + 2];
          if ((szByte & 0x80) !== 0) {
            const len = szByte & 0x7f;
            if (len > 2 && len < 64 && i + 3 + len <= scanLimit) {
              const cand = readUtf8(view, i + 3, len).replace(/\0/g, "").trim();
              if (/^[\x20-\x7e]+$/.test(cand)) {
                vendor = cand;
                break;
              }
            }
          }
        }
      }
      if (vendor) break;
    }

    const isWebm = findAscii(bytes, "webm", 0, 64) !== -1;
    return {
      ...empty,
      codec,
      codecVerified: true,
      container: isWebm ? "WebM" : "Matroska",
      sampleRate,
      vendor,
    };
  }

  // Helper: Parse ISO BMFF / MP4 / M4A (ftyp -> moov/stsd + ilst metadata)
  function parseMp4Header(view, bytes, empty) {
    const out = { ...empty, container: "MP4" };
    const limit = Math.min(view.byteLength, 262144);

    // Search for stsd box inside header to inspect authoritative audio sample entry fourCC
    const stsdIdx = findAscii(bytes, "stsd", 8, limit);
    if (stsdIdx !== -1 && stsdIdx + 20 <= view.byteLength) {
      const entryOff = stsdIdx + 12; // 4 ('stsd') + 4 (ver/flags) + 4 (entry count)
      const entrySize = view.getUint32(entryOff, false);
      const entryType = readAscii(view, entryOff + 4, 4);

      if (entryType === "alac") {
        out.codec = "ALAC";
        out.codecVerified = true;
        if (entryOff + 32 <= view.byteLength) {
          out.channels = view.getUint16(entryOff + 24, false) || 2;
          out.bitDepth = view.getUint16(entryOff + 26, false) || 16;
          out.sampleRate = view.getUint16(entryOff + 32, false) || 0;
        }
        // Check inner 'alac' specific config atom (24 bytes payload: bitDepth at +5, ch at +9, sr at +20)
        const innerAlac = findAscii(bytes, "alac", entryOff + 8, Math.min(limit, entryOff + entrySize));
        if (innerAlac !== -1 && innerAlac + 32 <= view.byteLength) {
          const cfgBitDepth = view.getUint8(innerAlac + 13);
          const cfgCh = view.getUint8(innerAlac + 17);
          const cfgSr = view.getUint32(innerAlac + 28, false);
          if (cfgBitDepth === 16 || cfgBitDepth === 24 || cfgBitDepth === 32) out.bitDepth = cfgBitDepth;
          if (cfgCh >= 1 && cfgCh <= 8) out.channels = cfgCh;
          if (cfgSr >= 8000 && cfgSr <= 384000) out.sampleRate = cfgSr;
        }
      } else if (entryType === "fLaC") {
        out.codec = "FLAC";
        out.codecVerified = true;
        const dfLa = findAscii(bytes, "dfLa", entryOff + 8, Math.min(limit, entryOff + entrySize));
        if (dfLa !== -1 && dfLa + 46 <= view.byteLength) {
          const siOff = dfLa + 12;
          const b10 = view.getUint8(siOff + 10);
          const b11 = view.getUint8(siOff + 11);
          const b12 = view.getUint8(siOff + 12);
          const b13 = view.getUint8(siOff + 13);
          out.sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
          out.channels = ((b12 >> 1) & 0x07) + 1;
          out.bitDepth = (((b12 & 0x01) << 4) | (b13 >> 4)) + 1;
        }
      } else if (entryType === "Opus") {
        out.codec = "Opus";
        out.codecVerified = true;
        out.sampleRate = 48000;
        if (entryOff + 26 <= view.byteLength) {
          out.channels = view.getUint16(entryOff + 24, false) || 2;
        }
      } else if (entryType === "mp4a") {
        out.codec = "AAC";
        out.codecVerified = true;
        if (entryOff + 34 <= view.byteLength) {
          out.channels = view.getUint16(entryOff + 24, false) || 2;
          out.sampleRate = view.getUint16(entryOff + 32, false) || 0;
        }
      } else if (entryType === "ec-3") {
        out.codec = "Dolby Digital+";
        out.codecVerified = true;
      } else if (entryType === "ac-3") {
        out.codec = "Dolby Digital";
        out.codecVerified = true;
      }
    }

    // Extract iTunes ilst atoms if present in header (Title, Artist, Album, Encoder)
    const ilstIdx = findAscii(bytes, "ilst", 8, limit);
    if (ilstIdx !== -1) {
      const readIlstAtom = (tagBytes) => {
        const end = Math.min(limit, ilstIdx + 32768);
        for (let i = ilstIdx + 4; i < end - 20; i++) {
          if (
            bytes[i] === tagBytes[0] &&
            bytes[i + 1] === tagBytes[1] &&
            bytes[i + 2] === tagBytes[2] &&
            bytes[i + 3] === tagBytes[3]
          ) {
            const dataIdx = findAscii(bytes, "data", i + 4, Math.min(end, i + 64));
            if (dataIdx !== -1 && dataIdx >= 4 && dataIdx + 12 <= view.byteLength) {
              const dataSize = view.getUint32(dataIdx - 4, false);
              const strLen = dataSize - 16;
              if (strLen > 0 && strLen < 512 && dataIdx + 12 + strLen <= view.byteLength) {
                return readUtf8(view, dataIdx + 12, strLen).trim();
              }
            }
          }
        }
        return "";
      };

      out.tagTitle = readIlstAtom([0xa9, 0x6e, 0x61, 0x6d]);  // ©nam
      out.tagArtist = readIlstAtom([0xa9, 0x41, 0x52, 0x54]); // ©ART
      out.tagAlbum = readIlstAtom([0xa9, 0x61, 0x6c, 0x62]);  // ©alb
      out.vendor = readIlstAtom([0xa9, 0x74, 0x6f, 0x6f]);    // ©too
    }

    return out.codecVerified ? out : null;
  }

  // Helper: Parse ID3v2 + MPEG Audio Frame Header (MP3 / MP2) + LAME encoder
  function parseMp3Header(view, bytes, empty) {
    let offset = 0;
    const out = { ...empty, container: "MP3" };
    let hasId3 = false;

    if (view.byteLength >= 10 && readAscii(view, 0, 3) === "ID3") {
      hasId3 = true;
      const verMajor = view.getUint8(3);
      const tagSize =
        ((view.getUint8(6) & 0x7f) << 21) |
        ((view.getUint8(7) & 0x7f) << 14) |
        ((view.getUint8(8) & 0x7f) << 7) |
        (view.getUint8(9) & 0x7f);

      // Parse ID3v2.3 / v2.4 text frames within available buffer
      if (verMajor === 3 || verMajor === 4) {
        let pos = 10;
        const end = Math.min(view.byteLength, 10 + tagSize);
        while (pos + 10 <= end) {
          const frameId = readAscii(view, pos, 4);
          if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
          const frameSize =
            verMajor === 4
              ? ((view.getUint8(pos + 4) & 0x7f) << 21) |
                ((view.getUint8(pos + 5) & 0x7f) << 14) |
                ((view.getUint8(pos + 6) & 0x7f) << 7) |
                (view.getUint8(pos + 7) & 0x7f)
              : view.getUint32(pos + 4, false);
          pos += 10;
          if (frameSize <= 0 || pos + frameSize > end) break;

          if (frameId === "TIT2" || frameId === "TPE1" || frameId === "TALB" || frameId === "TSSE") {
            const enc = view.getUint8(pos);
            let txt = "";
            if (enc === 0) txt = readLatin1(view, pos + 1, frameSize - 1);
            else if (enc === 1) txt = readUtf16(view, pos + 1, frameSize - 1, false);
            else if (enc === 2) txt = readUtf16(view, pos + 1, frameSize - 1, true);
            else if (enc === 3) txt = readUtf8(view, pos + 1, frameSize - 1);
            txt = txt.replace(/\0+$/g, "").trim();
            if (txt) {
              if (frameId === "TIT2" && !out.tagTitle) out.tagTitle = txt;
              else if (frameId === "TPE1" && !out.tagArtist) out.tagArtist = txt;
              else if (frameId === "TALB" && !out.tagAlbum) out.tagAlbum = txt;
              else if (frameId === "TSSE" && !out.vendor) out.vendor = txt;
            }
          }
          pos += frameSize;
        }
      }

      offset = 10 + tagSize;
      if (offset >= view.byteLength) {
        // ID3v2 tag (often large album art) exceeded initial slice; still verified MP3 container
        out.codec = "MP3";
        out.codecVerified = true;
        return out;
      }
    }

    // Locate MPEG Audio frame sync (11 set bits: 0xFF 0xE0)
    const srTable = {
      3: [44100, 48000, 32000], // MPEG 1
      2: [22050, 24000, 16000], // MPEG 2
      0: [11025, 12000, 8000],  // MPEG 2.5
    };
    const searchEnd = Math.min(view.byteLength - 4, offset + 4096);
    for (let i = offset; i <= searchEnd; i++) {
      if (bytes[i] !== 0xff || (bytes[i + 1] & 0xe0) !== 0xe0) continue;
      const versionId = (bytes[i + 1] >> 3) & 0x03;
      const layerId = (bytes[i + 1] >> 1) & 0x03;
      const brIdx = (bytes[i + 2] >> 4) & 0x0f;
      const srIdx = (bytes[i + 2] >> 2) & 0x03;
      const chMode = (bytes[i + 3] >> 6) & 0x03;

      if (versionId === 1 || layerId === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
      const sr = srTable[versionId]?.[srIdx] || 0;
      if (!sr) continue;

      out.codec = layerId === 1 ? "MP3" : layerId === 2 ? "MP2" : "MP1";
      out.codecVerified = true;
      out.sampleRate = sr;
      out.channels = chMode === 3 ? 1 : 2;

      // Scan first frame for LAME / Lavf encoder tag (after Xing / Info header)
      const lameIdx = findAscii(bytes, "LAME", i, Math.min(view.byteLength, i + 512));
      if (lameIdx !== -1 && lameIdx + 9 <= view.byteLength) {
        const lameStr = readAscii(view, lameIdx, 9).replace(/[^\x20-\x7e]/g, "").trim();
        if (lameStr.startsWith("LAME")) out.vendor = lameStr;
      } else if (!out.vendor) {
        const lavfIdx = findAscii(bytes, "Lavf", i, Math.min(view.byteLength, i + 512));
        if (lavfIdx !== -1 && lavfIdx + 12 <= view.byteLength) {
          out.vendor = readAscii(view, lavfIdx, 12).replace(/[^\x20-\x7e]/g, "").trim();
        }
      }
      return out;
    }

    if (hasId3) {
      out.codec = "MP3";
      out.codecVerified = true;
      return out;
    }
    return null;
  }

  // Helper: Parse AIFF / AIFC (FORM....AIFF / AIFC)
  function parseAiffHeader(view, empty) {
    let offset = 12;
    while (offset + 8 <= view.byteLength) {
      const chunkId = readAscii(view, offset, 4);
      const chunkSize = view.getUint32(offset + 4, false);
      offset += 8;
      if (chunkId === "COMM" && offset + 18 <= view.byteLength) {
        const channels = view.getUint16(offset, false);
        const totalSamples = view.getUint32(offset + 2, false);
        const bitDepth = view.getUint16(offset + 6, false);
        // 80-bit IEEE 754 extended float sample rate
        const exp = ((view.getUint8(offset + 8) & 0x7f) << 8) | view.getUint8(offset + 9);
        const hiMant = view.getUint32(offset + 10, false);
        const sr = exp > 0 ? Math.round(hiMant * Math.pow(2, exp - 16383 - 31)) : 0;
        return {
          ...empty,
          codec: "AIFF",
          codecVerified: true,
          container: "AIFF",
          channels,
          bitDepth,
          totalSamples,
          sampleRate: sr > 0 && sr <= 768000 ? sr : 0,
        };
      }
      offset += chunkSize + (chunkSize % 2);
      if (chunkSize === 0) break;
    }
    return null;
  }

  // Extensible Pure JS Binary Magic-Bytes & Container Header Parser
  // Supports: FLAC, WAV (+ PCM zero-pad & LIST/INFO), Ogg (Opus/Vorbis/FLAC),
  // WebM/Matroska (Opus/Vorbis/FLAC/AAC/MP3), MP4/M4A (ALAC/FLAC/Opus/AAC), MP3 (ID3v2+LAME), AIFF
  function parseAudioHeader(arrayBuffer, fileName = "") {
    const fallbackCodec = inferCodecFromName(fileName);
    const empty = {
      codec: fallbackCodec,
      codecVerified: false,
      container: "",
      sampleRate: 0,
      origSampleRate: 0,
      bitDepth: 0,
      channels: 0,
      totalSamples: 0,
      md5: "",
      effectiveBitDepth: 0,
      isZeroPadded: false,
      bitDepthSource: "",
      vendor: "",
      tagTitle: "",
      tagArtist: "",
      tagAlbum: "",
    };
    if (!arrayBuffer || arrayBuffer.byteLength < 12) return empty;

    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    const magic4 = readAscii(view, 0, 4);

    // 1. FLAC ("fLaC")
    if (magic4 === "fLaC") {
      let offset = 4;
      const result = { ...empty, codec: "FLAC", codecVerified: true, container: "FLAC" };
      let foundStreamInfo = false;
      let foundVorbis = false;

      while (offset + 4 <= view.byteLength) {
        const headerByte = view.getUint8(offset);
        const isLast = (headerByte & 0x80) !== 0;
        const blockType = headerByte & 0x7f;
        const blockLen =
          (view.getUint8(offset + 1) << 16) |
          (view.getUint8(offset + 2) << 8) |
          view.getUint8(offset + 3);
        offset += 4;

        if (blockType === 0 && !foundStreamInfo && offset + 34 <= view.byteLength) {
          const b10 = view.getUint8(offset + 10);
          const b11 = view.getUint8(offset + 11);
          const b12 = view.getUint8(offset + 12);
          const b13 = view.getUint8(offset + 13);

          const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
          const channels = ((b12 >> 1) & 0x07) + 1;
          const bitDepth = (((b12 & 0x01) << 4) | (b13 >> 4)) + 1;
          const totalSamples = (b13 & 0x0f) * 4294967296 + view.getUint32(offset + 14, false);

          let md5 = "";
          let nonZero = false;
          for (let i = 0; i < 16; i++) {
            const b = view.getUint8(offset + 18 + i);
            if (b !== 0) nonZero = true;
            md5 += b.toString(16).padStart(2, "0");
          }

          result.sampleRate = sampleRate > 0 ? sampleRate : 0;
          result.bitDepth = bitDepth > 0 ? bitDepth : 0;
          result.channels = channels > 0 ? channels : 0;
          result.totalSamples = totalSamples > 0 ? totalSamples : 0;
          result.md5 = nonZero ? md5 : "";
          foundStreamInfo = true;
        } else if (blockType === 4 && !foundVorbis && blockLen > 0 && offset + 4 <= view.byteLength) {
          const vc = parseVorbisCommentBlock(view, offset, blockLen);
          if (vc) {
            result.vendor = vc.vendor;
            result.tagTitle = vc.tagTitle;
            result.tagArtist = vc.tagArtist;
            result.tagAlbum = vc.tagAlbum;
            foundVorbis = true;
          }
        }

        if (foundStreamInfo && foundVorbis) break;
        offset += blockLen;
        if (isLast || blockLen < 0) break;
      }

      return result;
    }

    // 2. WAV / RIFF ("RIFF....WAVE")
    if (magic4 === "RIFF" && readAscii(view, 8, 4) === "WAVE") {
      let offset = 12;
      let audioFormat = 0;
      let channels = 0;
      let sampleRate = 0;
      let bitDepth = 0;
      let totalSamples = 0;
      let pcmCheck = null;
      let tagTitle = "";
      let tagArtist = "";
      let tagAlbum = "";
      let vendor = "";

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
            const subFmt = view.getUint16(offset + 24, true);
            if (subFmt === 1 || subFmt === 3) audioFormat = subFmt;
          }
        } else if (chunkId === "LIST" && offset + 4 <= view.byteLength && readAscii(view, offset, 4) === "INFO") {
          let sub = offset + 4;
          const listEnd = Math.min(view.byteLength, offset + chunkSize);
          while (sub + 8 <= listEnd) {
            const id = readAscii(view, sub, 4);
            const sz = view.getUint32(sub + 4, true);
            sub += 8;
            if (sz > 0 && sub + sz <= listEnd) {
              const val = readUtf8(view, sub, sz).replace(/\0+$/g, "").trim();
              if (id === "INAM" && !tagTitle) tagTitle = val;
              else if (id === "IART" && !tagArtist) tagArtist = val;
              else if (id === "IPRD" && !tagAlbum) tagAlbum = val;
              else if (id === "ISFT" && !vendor) vendor = val;
            }
            sub += sz + (sz % 2);
            if (sz === 0) break;
          }
        } else if (chunkId === "data") {
          const frameBytes = channels * (bitDepth >> 3);
          if (frameBytes > 0 && chunkSize > 0) {
            totalSamples = Math.floor(chunkSize / frameBytes);
          }
          if (audioFormat === 1 && bitDepth >= 16) {
            pcmCheck = inspectWavPcmBitDepth(view, offset, chunkSize, bitDepth);
          }
          break;
        }

        offset += chunkSize + (chunkSize % 2);
        if (chunkSize === 0) break;
      }

      return {
        ...empty,
        codec: "WAV",
        codecVerified: true,
        container: "RIFF",
        sampleRate,
        bitDepth,
        channels,
        totalSamples,
        effectiveBitDepth: pcmCheck?.effectiveBitDepth || 0,
        isZeroPadded: Boolean(pcmCheck?.isZeroPadded),
        bitDepthSource: pcmCheck?.bitDepthSource || "",
        vendor,
        tagTitle,
        tagArtist,
        tagAlbum,
      };
    }

    // 3. Ogg Container ("OggS" -> Opus / Vorbis / Ogg FLAC)
    if (magic4 === "OggS") {
      const ogg = parseOggHeader(view, empty);
      if (ogg) return ogg;
    }

    // 4. WebM / Matroska (EBML 0x1A 0x45 0xDF 0xA3)
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      const ebml = parseEbmlHeader(view, bytes, empty);
      if (ebml) return ebml;
    }

    // 5. MP4 / M4A / MOV (ISO BMFF "ftyp" at offset 4)
    if (view.byteLength >= 12 && readAscii(view, 4, 4) === "ftyp") {
      const mp4 = parseMp4Header(view, bytes, empty);
      if (mp4) return mp4;
    }

    // 6. AIFF / AIFC ("FORM....AIFF" / "AIFC")
    if (magic4 === "FORM" && (readAscii(view, 8, 4) === "AIFF" || readAscii(view, 8, 4) === "AIFC")) {
      const aiff = parseAiffHeader(view, empty);
      if (aiff) return aiff;
    }

    // 7. MP3 ("ID3" tag OR raw MPEG audio frame sync 0xFFE0)
    if (readAscii(view, 0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
      const mp3 = parseMp3Header(view, bytes, empty);
      if (mp3) return mp3;
    }

    return empty;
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


  // Authentic TT Dynamic Range / DR14 (foobar2000 foo_dr standard):
  // Non-overlapping 3.0s blocks per channel, RMS = sqrt(2 * mean(x^2)),
  // DR = 20 * log10(2nd_highest_block_peak / RMS_of_top_20%_loudest_blocks), averaged across L/R.
  function computeDr14FromBlocks(rmsSqArr, peakArr) {
    const n = rmsSqArr.length;
    if (!n) return null;
    const sortedRmsSq = rmsSqArr.slice().sort((a, b) => b - a);
    const sortedPeaks = peakArr.slice().sort((a, b) => b - a);
    const topCount = Math.max(1, Math.floor(n * 0.2));
    let sumTopSq = 0;
    for (let i = 0; i < topCount; i++) sumTopSq += sortedRmsSq[i];
    const top20Rms = Math.sqrt(sumTopSq / topCount);
    const refPeak = n >= 2 ? sortedPeaks[1] : sortedPeaks[0];
    if (top20Rms <= 1e-9 || refPeak <= 1e-9) return null;
    return Math.max(0, Math.min(40, 20 * Math.log10(refPeak / top20Rms)));
  }

  function computeDr14Offline(chL, chR, sr) {
    if (!chL || !chL.length || !sr) return null;
    const blockLen = Math.max(1, Math.round(sr * 3.0));
    const len = chL.length;
    const numBlocks = Math.floor(len / blockLen);

    const evalChannel = (ch) => {
      const rmsSqArr = [];
      const peakArr = [];
      if (numBlocks >= 1) {
        for (let b = 0; b < numBlocks; b++) {
          const start = b * blockLen;
          const end = start + blockLen;
          let sumSq = 0;
          let peak = 0;
          for (let i = start; i < end; i++) {
            const v = ch[i];
            const av = v < 0 ? -v : v;
            if (av > peak) peak = av;
            sumSq += v * v;
          }
          const rmsSq = (2 * sumSq) / blockLen;
          if (rmsSq > 1e-10 && peak > 1e-5) {
            rmsSqArr.push(rmsSq);
            peakArr.push(peak);
          }
        }
      } else {
        let sumSq = 0;
        let peak = 0;
        for (let i = 0; i < len; i++) {
          const v = ch[i];
          const av = v < 0 ? -v : v;
          if (av > peak) peak = av;
          sumSq += v * v;
        }
        const rmsSq = (2 * sumSq) / len;
        if (rmsSq > 1e-10 && peak > 1e-5) {
          rmsSqArr.push(rmsSq);
          peakArr.push(peak);
        }
      }
      return computeDr14FromBlocks(rmsSqArr, peakArr);
    };

    const drL = evalChannel(chL);
    const drR = chR && chR !== chL ? evalChannel(chR) : drL;
    if (drL !== null && drR !== null) return 0.5 * (drL + drR);
    return drL !== null ? drL : drR;
  }

  // Live DR14 Tracker matching offline TT Dynamic Range / foo_dr (3-second block accumulator)
  class Dr14Tracker {
    constructor(tickMs = 25) {
      this.tickMs = Math.max(10, tickMs);
      this.framesPerBlock = Math.max(4, Math.round(3000 / this.tickMs));
      this.reset();
    }

    reset() {
      this.curFrames = 0;
      this.curSumSqL = 0;
      this.curSumSqR = 0;
      this.curPeakL = 0;
      this.curPeakR = 0;
      this.blocksRmsSqL = [];
      this.blocksPeakL = [];
      this.blocksRmsSqR = [];
      this.blocksPeakR = [];
      this.drDb = null;
    }

    pushStats(meanSqL, meanSqR, peakL, peakR) {
      if (meanSqL <= 1e-10 && meanSqR <= 1e-10) {
        return this.drDb;
      }

      this.curFrames += 1;
      this.curSumSqL += meanSqL;
      this.curSumSqR += meanSqR;
      if (peakL > this.curPeakL) this.curPeakL = peakL;
      if (peakR > this.curPeakR) this.curPeakR = peakR;

      if (this.curFrames >= this.framesPerBlock) {
        const rmsSqL = (2 * this.curSumSqL) / this.curFrames;
        const rmsSqR = (2 * this.curSumSqR) / this.curFrames;
        if (rmsSqL > 1e-10 && this.curPeakL > 1e-5) {
          this.blocksRmsSqL.push(rmsSqL);
          this.blocksPeakL.push(this.curPeakL);
          if (this.blocksRmsSqL.length > 1200) {
            this.blocksRmsSqL.shift();
            this.blocksPeakL.shift();
          }
        }
        if (rmsSqR > 1e-10 && this.curPeakR > 1e-5) {
          this.blocksRmsSqR.push(rmsSqR);
          this.blocksPeakR.push(this.curPeakR);
          if (this.blocksRmsSqR.length > 1200) {
            this.blocksRmsSqR.shift();
            this.blocksPeakR.shift();
          }
        }
        this.curFrames = 0;
        this.curSumSqL = 0;
        this.curSumSqR = 0;
        this.curPeakL = 0;
        this.curPeakR = 0;
        this._recompute(false);
      } else if (this.blocksRmsSqL.length < 2 && this.curFrames >= Math.min(8, this.framesPerBlock)) {
        // Provide responsive live estimate during the first 3-6 seconds before 2 full blocks complete
        this._recompute(true);
      }

      return this.drDb;
    }

    _recompute(includeCurrent) {
      let rmsL = this.blocksRmsSqL;
      let pkL = this.blocksPeakL;
      let rmsR = this.blocksRmsSqR;
      let pkR = this.blocksPeakR;

      if (includeCurrent && this.curFrames > 0) {
        const cRmsL = (2 * this.curSumSqL) / this.curFrames;
        const cRmsR = (2 * this.curSumSqR) / this.curFrames;
        if (cRmsL > 1e-10 && this.curPeakL > 1e-5) {
          rmsL = [...rmsL, cRmsL];
          pkL = [...pkL, this.curPeakL];
        }
        if (cRmsR > 1e-10 && this.curPeakR > 1e-5) {
          rmsR = [...rmsR, cRmsR];
          pkR = [...pkR, this.curPeakR];
        }
      }

      const drL = computeDr14FromBlocks(rmsL, pkL);
      const drR = computeDr14FromBlocks(rmsR, pkR);
      if (drL !== null && drR !== null) {
        this.drDb = Math.round(0.5 * (drL + drR) * 10) / 10;
      } else if (drL !== null) {
        this.drDb = Math.round(drL * 10) / 10;
      } else if (drR !== null) {
        this.drDb = Math.round(drR * 10) / 10;
      }
    }
  }

  function detectCutoffHz(holdArr, sr, fftSz = DEFAULT_FFT_SIZE, avgArr = null) {
    const binHz = sr / fftSz;
    const nyquist = sr / 2;

    // Reference bin width = 48 kHz / 8192-pt (5.86 Hz). Wider FFT bins integrate more
    // broadband noise power (+3 dB per doubling of binHz), used for Hi-Res noise caps.
    const binNoiseShiftDb = Math.max(-6, Math.min(12, 10 * Math.log10(binHz / 5.859375)));

    const midStart = Math.min(holdArr.length - 1, Math.floor(2000 / binHz));
    const midEnd = Math.min(holdArr.length - 1, Math.max(midStart, Math.floor(8000 / binHz)));
    const midVals = [];
    for (let i = midStart; i <= midEnd; i++) {
      midVals.push(holdArr[i]);
    }
    const refDb = percentile(midVals, 0.8);
    if (refDb < -72) return { cutoffHz: null, refDb, isBrickwall: false };

    let useAvg = Boolean(avgArr && avgArr.length === holdArr.length);
    let avgRefDb = -140;
    if (useAvg) {
      const avgMidVals = [];
      for (let i = midStart; i <= midEnd; i++) {
        avgMidVals.push(avgArr[i]);
      }
      avgRefDb = percentile(avgMidVals, 0.8);
      if (avgRefDb < -110) useAvg = false;
    }

    const isHiRes = nyquist > 30000;
    let threshold;
    let avgDeadFloor = -102;
    let deadAvgPeakThreshold = -84;

    if (isHiRes) {
      // Hi-Res (e.g. 96 kHz -> 48 kHz Nyquist): inspect BOTH the near-Nyquist edge AND the
      // pre-rolloff ultrasonic shelf (38-43.8 kHz) so Windows/Chrome's 44-48 kHz anti-aliasing
      // filter on Live Capture cannot depress noiseFloorDb and drift Cutoff above Full Scan.
      const nfMin = -108 + binNoiseShiftDb;
      const nfCap = -84 + binNoiseShiftDb;

      const edgeLow = Math.max(nyquist - 4000, 38000);
      const edgeHigh = nyquist - 200;
      let edgeDb = -102 + binNoiseShiftDb;
      let avgNf = -112;

      if (edgeLow < edgeHigh) {
        const eStart = Math.min(holdArr.length - 1, Math.floor(edgeLow / binHz));
        const eEnd = Math.min(holdArr.length - 1, Math.max(eStart, Math.floor(edgeHigh / binHz)));
        const eVals = [];
        for (let i = eStart; i <= eEnd; i++) eVals.push(holdArr[i]);
        if (eVals.length > 0) {
          edgeDb = percentile(eVals, 0.35);
        }
        if (useAvg) {
          const avgEVals = [];
          for (let i = eStart; i <= eEnd; i++) avgEVals.push(avgArr[i]);
          if (avgEVals.length > 0) avgNf = percentile(avgEVals, 0.15);
        }
      }

      let noiseFloorDb = edgeDb;
      const shelfLow = Math.max(38000, nyquist - 10000);
      const shelfHigh = Math.min(nyquist - 4200, Math.max(shelfLow + 2000, nyquist - 4200));
      if (shelfLow + 1500 < shelfHigh) {
        const sStart = Math.min(holdArr.length - 1, Math.floor(shelfLow / binHz));
        const sEnd = Math.min(holdArr.length - 1, Math.max(sStart, Math.floor(shelfHigh / binHz)));
        const sVals = [];
        for (let i = sStart; i <= sEnd; i++) sVals.push(holdArr[i]);
        if (sVals.length >= 8) {
          const sP20 = percentile(sVals, 0.2);
          const sP50 = percentile(sVals, 0.5);
          const sP80 = percentile(sVals, 0.8);
          // Flat ultrasonic studio noise shelf (spread <= 5 dB & >= 42 dB below mid ref)
          if (sP80 - sP20 <= 5.0 && sP50 < refDb - 42.0) {
            noiseFloorDb = Math.max(noiseFloorDb, sP50);
            if (useAvg) {
              const avgSVals = [];
              for (let i = sStart; i <= sEnd; i++) avgSVals.push(avgArr[i]);
              if (avgSVals.length > 0) {
                avgNf = Math.max(avgNf, percentile(avgSVals, 0.35));
              }
            }
          }
        }
      }

      noiseFloorDb = Math.max(nfMin, Math.min(nfCap, noiseFloorDb));
      threshold = Math.max(refDb - 60.0, noiseFloorDb + 5.5);
      if (useAvg) {
        avgDeadFloor = Math.max(-106.0, Math.min(-84.0, Math.max(avgRefDb - 54.0, avgNf + 4.0)));
      }
      deadAvgPeakThreshold = Math.min(-76.0, Math.max(threshold + 5.0, refDb - 46.0));
    } else {
      // Standard 44.1/48 kHz: anchor threshold to the real near-Nyquist noise floor (both 44.1k
      // and 48k) without arbitrary bass penalties, so loud clean tracks keep full bandwidth while
      // avgSpec cross-checking rejects dead-average clipping/resampler shelves.
      const nfLow = nyquist >= 23500 ? Math.max(nyquist - 1400, 22600) : Math.max(nyquist - 900, 21100);
      const nfHigh = nyquist - 40;
      let noiseFloorDb = -107;
      let avgNf = -112;

      if (nyquist >= 21000 && nfLow < nfHigh) {
        const nfStart = Math.min(holdArr.length - 1, Math.floor(nfLow / binHz));
        const nfEnd = Math.min(holdArr.length - 1, Math.max(nfStart, Math.floor(nfHigh / binHz)));
        const nfVals = [];
        for (let i = nfStart; i <= nfEnd; i++) nfVals.push(holdArr[i]);
        if (nfVals.length > 0) {
          noiseFloorDb = Math.max(-114, Math.min(-101, percentile(nfVals, 0.15)));
        }
        if (useAvg) {
          const avgNfVals = [];
          for (let i = nfStart; i <= nfEnd; i++) avgNfVals.push(avgArr[i]);
          if (avgNfVals.length > 0) avgNf = percentile(avgNfVals, 0.15);
        }
      }

      threshold = Math.max(-100.5, Math.min(-93.0, Math.max(refDb - 65.0, noiseFloorDb + 4.5)));
      if (useAvg) {
        avgDeadFloor = Math.max(-108.0, Math.min(-99.5, Math.max(avgRefDb - 57.0, avgNf + 3.5)));
      }
      deadAvgPeakThreshold = Math.min(-86.0, Math.max(threshold + 7.0, refDb - 48.0));
    }

    const stepHz = Math.max(isHiRes ? 400 : 150, Math.ceil(binHz));
    const bands = [];

    for (let f = 8000; f <= nyquist - stepHz; f += stepHz) {
      const bStart = Math.min(holdArr.length - 1, Math.floor(f / binHz));
      const bEnd = Math.min(holdArr.length - 1, Math.max(bStart, Math.floor((f + stepHz) / binHz)));
      const slice = [];
      const avgSlice = useAvg ? [] : null;
      for (let i = bStart; i <= bEnd; i++) {
        slice.push(holdArr[i]);
        if (avgSlice) avgSlice.push(avgArr[i]);
      }
      bands.push({
        freq: f + stepHz / 2,
        db: percentile(slice, 0.9),
        avgDb: avgSlice ? percentile(avgSlice, 0.8) : -140,
      });
    }

    if (bands.length < 4) return { cutoffHz: 8000, refDb, isBrickwall: true };

    const isBandActive = (idx) => {
      if (bands[idx].db <= threshold) return false;
      // If sustained average energy is dead at the floor, reject weak transient clipping tails
      if (useAvg && bands[idx].avgDb <= avgDeadFloor && bands[idx].db <= deadAvgPeakThreshold) {
        return false;
      }
      return true;
    };

    let hitIdx = -1;
    for (let i = bands.length - 1; i >= 1; i--) {
      if (isBandActive(i) && isBandActive(i - 1)) {
        hitIdx = i;
        break;
      }
    }

    if (hitIdx < 0) return { cutoffHz: 8000, refDb, isBrickwall: true };

    // Anti-Resonance-Spike & Avg-Assisted Brickwall Cliff Refinement:
    // 1) Caps pre-cliff shoulder by the 1.5 kHz wide median baseline so narrow resonance spikes
    //    (e.g. 15.7k CRT whine or slowed filter ringing) cannot trigger false brickwall cutoffs.
    // 2) Cross-checks sustained avgSpec to catch codec brickwalls masked by flat clipping shelves.
    const narrowSteps = Math.max(2, Math.min(4, Math.round((isHiRes ? 1000 : 450) / stepHz)));
    const wideSteps = Math.max(narrowSteps + 1, Math.min(6, Math.round((isHiRes ? 1600 : 750) / stepHz)));
    const widePreSteps = Math.max(wideSteps + 2, Math.round((isHiRes ? 2800 : 1500) / stepHz));
    const belowIdx = Math.max(0, hitIdx - narrowSteps);
    const aboveIdx = Math.min(bands.length - 1, hitIdx + narrowSteps);
    const dropDb = bands[belowIdx].db - bands[aboveIdx].db;
    let isBrickwall = dropDb >= 25;

    let refinedIdx = hitIdx;
    const searchBack = Math.max(wideSteps, Math.round((isHiRes ? 3600 : 3800) / stepHz));
    const maxCliffFreq = nyquist - (isHiRes ? 2000 : 1100);
    const maxAvgShelfFreq = nyquist - (isHiRes ? 2500 : (nyquist >= 23500 ? 1800 : 1100));
    const minShelfTailSteps = Math.max(4, Math.round((isHiRes ? 2000 : 1200) / stepHz));
    let bestScore = 0;
    let bestCliffIdx = -1;
    let bestCliffPreLevel = -140;
    let bestCliffIsAvgShelf = false;

    for (let k = Math.max(narrowSteps, hitIdx - searchBack); k <= hitIdx; k++) {
      if (bands[k].freq > maxCliffFreq) continue;

      const narrowPreVals = [];
      for (let j = Math.max(0, k - narrowSteps); j < k; j++) narrowPreVals.push(bands[j].db);
      const widePreVals = [];
      const widePreAvgVals = useAvg ? [] : null;
      for (let j = Math.max(0, k - widePreSteps); j < k; j++) {
        widePreVals.push(bands[j].db);
        if (widePreAvgVals) widePreAvgVals.push(bands[j].avgDb);
      }
      const postVals = [];
      for (let j = k; j < Math.min(bands.length, k + narrowSteps + 1); j++) {
        postVals.push(bands[j].db);
      }
      if (!narrowPreVals.length || !widePreVals.length || !postVals.length) continue;

      const narrowPre = percentile(narrowPreVals, 0.7);
      const widePre = percentile(widePreVals, 0.5);
      const preLevel = Math.min(narrowPre, widePre + 3.0);
      const postLevel = percentile(postVals, 0.5);
      const narrowSlope = preLevel - postLevel;

      const immediateDrop =
        Math.min(bands[Math.max(0, k - 1)].db, widePre + 4.0) -
        bands[Math.min(bands.length - 1, k + narrowSteps - 1)].db;

      const tailVals = [];
      const tailAvgVals = useAvg ? [] : null;
      for (let j = Math.min(bands.length - 1, k + wideSteps); j < bands.length; j++) {
        tailVals.push(bands[j].db);
        if (tailAvgVals) tailAvgVals.push(bands[j].avgDb);
      }
      const tailPeak = tailVals.length ? percentile(tailVals, 0.85) : -140;

      const isClassicBrickwall =
        narrowSlope >= 24 &&
        immediateDrop >= 20 &&
        preLevel > refDb - 36 &&
        tailPeak < preLevel - 22;

      let isAvgShelfBrickwall = false;
      if (
        useAvg &&
        widePreAvgVals.length &&
        tailAvgVals.length >= minShelfTailSteps &&
        bands[k].freq <= maxAvgShelfFreq
      ) {
        const preAvgLevel = percentile(widePreAvgVals, 0.6);
        const tailAvgPeak = percentile(tailAvgVals, 0.85);
        isAvgShelfBrickwall =
          preAvgLevel > avgDeadFloor + 4.0 &&
          tailAvgPeak <= avgDeadFloor &&
          narrowSlope >= 14 &&
          tailPeak < preLevel - 15 &&
          preLevel > refDb - 38;
      }

      if (isClassicBrickwall || isAvgShelfBrickwall) {
        const score = narrowSlope + (isAvgShelfBrickwall ? 6 : 0);
        if (score > bestScore) {
          bestScore = score;
          bestCliffIdx = k;
          bestCliffPreLevel = preLevel;
          bestCliffIsAvgShelf = isAvgShelfBrickwall;
        }
      }
    }

    if (bestCliffIdx >= 0) {
      isBrickwall = true;
      const midDrop = bestCliffPreLevel - 16.0;
      refinedIdx = bestCliffIdx;
      let snapped = false;

      for (
        let j = Math.max(0, bestCliffIdx - narrowSteps);
        j < Math.min(bands.length - 1, bestCliffIdx + narrowSteps);
        j++
      ) {
        if (bands[j].db >= midDrop && bands[j + 1].db < midDrop) {
          refinedIdx = j;
          snapped = true;
          break;
        }
      }

      if (!snapped && bestCliffIsAvgShelf && useAvg) {
        const avgCross = avgDeadFloor + 3.0;
        for (
          let j = Math.max(0, bestCliffIdx - narrowSteps);
          j < Math.min(bands.length - 1, bestCliffIdx + narrowSteps);
          j++
        ) {
          if (bands[j].avgDb >= avgCross && bands[j + 1].avgDb < avgCross) {
            refinedIdx = j;
            break;
          }
        }
      }
    }

    return { cutoffHz: Math.round(bands[refinedIdx].freq), refDb, isBrickwall };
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

  function downsampleToArray(srcArr, outCount, reuseArr) {
    const out = reuseArr && reuseArr.length === outCount ? reuseArr : new Float32Array(outCount);
    const binCount = srcArr.length;
    const step = binCount / outCount;

    for (let i = 0; i < outCount; i++) {
      const start = Math.floor(i * step);
      const end = Math.min(binCount, Math.max(start + 1, Math.floor((i + 1) * step)));
      let maxVal = -140;
      for (let j = start; j < end; j++) {
        if (srcArr[j] > maxVal) maxVal = srcArr[j];
      }
      out[i] = maxVal;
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

  function computeLog31ToArray(srcArr, sr, fftSz, reuseArr) {
    const n = ISO_31_BANDS.length;
    const out = reuseArr && reuseArr.length === n ? reuseArr : new Float32Array(n);
    const binHz = sr / fftSz;
    const maxIdx = srcArr.length - 1;
    const halfStep = Math.pow(2, 1 / 6);

    for (let i = 0; i < n; i++) {
      const fc = ISO_31_BANDS[i];
      const fLow = fc / halfStep;
      const fHigh = fc * halfStep;
      const bStart = Math.max(1, Math.min(maxIdx, Math.floor(fLow / binHz)));
      const bEnd = Math.max(bStart, Math.min(maxIdx, Math.ceil(fHigh / binHz)));

      let maxVal = -140;
      for (let b = bStart; b <= bEnd; b++) {
        if (srcArr[b] > maxVal) maxVal = srcArr[b];
      }
      out[i] = maxVal;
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

  function formatBitDepthLabel(declared, effective, isZeroPadded) {
    if (!declared) return "";
    if (isZeroPadded && effective > 0) return `${effective}→${declared} PAD`;
    if (effective > 0 && effective === declared) return `${effective}/${declared}-bit`;
    return `${declared}-bit`;
  }

  function formatSpecSummary(info) {
    const parts = [];
    if (info.title) parts.push(info.title);

    const fmtBits = [];
    if (info.codec) fmtBits.push(info.codec.toUpperCase());
    if (info.avgKbps > 0) fmtBits.push(`${info.avgKbps} kbps`);
    const bitLbl = formatBitDepthLabel(
      info.nativeBitDepth,
      info.effectiveBitDepth,
      info.isZeroPadded
    );
    const srHz = info.nativeSampleRate || info.sampleRate || 0;
    const srLbl = srHz > 0 ? `${(srHz / 1000).toFixed(1)} kHz` : "";
    const detail = [bitLbl, srLbl].filter(Boolean).join(" / ");
    if (detail) fmtBits.push(`(${detail})`);
    if (fmtBits.length) parts.push(fmtBits.join(" "));

    if (info.vendor) parts.push(`Enc: ${shortenVendor(info.vendor)}`);
    if (info.cutoffHz) parts.push(`Cutoff ~${(info.cutoffHz / 1000).toFixed(1)} kHz`);
    if (info.integratedLufs != null) parts.push(`I ${info.integratedLufs.toFixed(1)} LUFS`);
    if (info.shortTermLufs != null) {
      parts.push(`${info.isFullScan ? "MaxS" : "S"} ${info.shortTermLufs.toFixed(1)} LUFS`);
    }
    if (info.lraLu != null) parts.push(`LRA ${info.lraLu.toFixed(1)} LU`);
    if (info.plrDb != null) parts.push(`PLR ${info.plrDb.toFixed(1)} dB`);
    const tp = info.maxTruePeakDbtp > -90 ? info.maxTruePeakDbtp : info.truePeakDbtp;
    if (tp != null && tp > -90) parts.push(`TP ${tp.toFixed(1)} dBTP`);
    if (info.crestDb != null) parts.push(`DR ${info.crestDb.toFixed(1)} dB`);
    if (info.phaseCorr != null) {
      parts.push(`Φ ${info.phaseCorr >= 0 ? "+" : ""}${info.phaseCorr.toFixed(2)}`);
    }
    if (info.fftSize) parts.push(`FFT ${info.fftSize}-pt`);
    return parts.join(" | ");
  }

  // Dynamic cached Radix-2 FFT tables
  const fftTableCache = new Map();

  function getFftTables(n) {
    let tbl = fftTableCache.get(n);
    if (tbl) return tbl;

    const bitRev = new Uint32Array(n);
    const win = new Float32Array(n);
    const half = n >> 1;
    const cos = new Float32Array(half);
    const sin = new Float32Array(half);
    const bits = Math.round(Math.log2(n));
    const denom = n - 1;

    for (let i = 0; i < n; i++) {
      let x = i;
      let y = 0;
      for (let b = 0; b < bits; b++) {
        y = (y << 1) | (x & 1);
        x >>= 1;
      }
      bitRev[i] = y;
      // Blackman window (alpha = 0.16) matching Web Audio API AnalyserNode sidelobe rejection
      const phase = (2 * Math.PI * i) / denom;
      win[i] = 0.42 - 0.5 * Math.cos(phase) + 0.08 * Math.cos(2 * phase);
    }
    for (let k = 0; k < half; k++) {
      const angle = (-2 * Math.PI * k) / n;
      cos[k] = Math.cos(angle);
      sin[k] = Math.sin(angle);
    }

    tbl = { bitRev, win, hann: win, cos, sin };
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

  // Exact ITU-R BS.1770-4 Stage 1 Pre-Filter (High-Shelf) at arbitrary sample rate
  function makeKWeightingShelfCoeffs(sr) {
    const f0 = 1681.974450955533;
    const G = 3.999843853973347;
    const Q = 0.7071752369554196;
    const K = Math.tan((Math.PI * f0) / sr);
    const Vh = Math.pow(10, G / 20);
    const Vb = Math.pow(Vh, 0.4996667741545416);
    const a0 = 1 + K / Q + K * K;

    return {
      b0: (Vh + (Vb * K) / Q + K * K) / a0,
      b1: (2 * (K * K - Vh)) / a0,
      b2: (Vh - (Vb * K) / Q + K * K) / a0,
      a1: (2 * (K * K - 1)) / a0,
      a2: (1 - K / Q + K * K) / a0,
    };
  }

  // Exact ITU-R BS.1770-4 Stage 2 RLB Weighting (High-Pass) at arbitrary sample rate
  function makeKWeightingHpCoeffs(sr) {
    const f0 = 38.13547087602444;
    const Q = 0.5003270373238773;
    const K = Math.tan((Math.PI * f0) / sr);
    const a0 = 1 + K / Q + K * K;

    return {
      b0: 1.0,
      b1: -2.0,
      b2: 1.0,
      a1: (2 * (K * K - 1)) / a0,
      a2: (1 - K / Q + K * K) / a0,
    };
  }

  // Build exact ITU-R BS.1770-4 K-Weighting nodes for live Web Audio contexts.
  // Uses IIRFilterNode (bit-exact match with offline Full Scan; avoids BiquadFilterNode's
  // dB-unit Q bug on highpass filters which previously over-boosted 30-100 Hz sub-bass).
  function createKWeightingNodes(audioCtx) {
    const sr = audioCtx.sampleRate || 48000;
    const s = makeKWeightingShelfCoeffs(sr);
    const h = makeKWeightingHpCoeffs(sr);

    if (typeof audioCtx.createIIRFilter === "function") {
      const kShelf = audioCtx.createIIRFilter([s.b0, s.b1, s.b2], [1, s.a1, s.a2]);
      const kHighpass = audioCtx.createIIRFilter([h.b0, h.b1, h.b2], [1, h.a1, h.a2]);
      kShelf.connect(kHighpass);
      return { input: kShelf, output: kHighpass, nodes: [kShelf, kHighpass] };
    }

    // Safe fallback if IIRFilterNode is unavailable (convert linear Q=0.5003 -> -6.015 dB)
    const kShelf = audioCtx.createBiquadFilter();
    kShelf.type = "highshelf";
    kShelf.frequency.value = 1681.974;
    kShelf.gain.value = 3.9998;

    const kHighpass = audioCtx.createBiquadFilter();
    kHighpass.type = "highpass";
    kHighpass.frequency.value = 38.135;
    kHighpass.Q.value = 20 * Math.log10(0.5003270373238773);

    kShelf.connect(kHighpass);
    return { input: kShelf, output: kHighpass, nodes: [kShelf, kHighpass] };
  }

  function createBiquadState() {
    return { x1: 0, x2: 0, y1: 0, y2: 0 };
  }

  // Zero-allocation streaming 2-stage K-Weighting over a slice [start, end) -> returns sum of squares
  function computeKWeightedHopSumSq(src, start, end, shelfC, hpC, stShelf, stHp) {
    const sb0 = shelfC.b0, sb1 = shelfC.b1, sb2 = shelfC.b2, sa1 = shelfC.a1, sa2 = shelfC.a2;
    const hb0 = hpC.b0, hb1 = hpC.b1, hb2 = hpC.b2, ha1 = hpC.a1, ha2 = hpC.a2;
    let sx1 = stShelf.x1, sx2 = stShelf.x2, sy1 = stShelf.y1, sy2 = stShelf.y2;
    let hx1 = stHp.x1, hx2 = stHp.x2, hy1 = stHp.y1, hy2 = stHp.y2;
    let sumSq = 0;

    for (let i = start; i < end; i++) {
      const x0 = src[i];
      const yS = sb0 * x0 + sb1 * sx1 + sb2 * sx2 - sa1 * sy1 - sa2 * sy2;
      sx2 = sx1;
      sx1 = x0;
      sy2 = sy1;
      sy1 = yS;

      const yH = hb0 * yS + hb1 * hx1 + hb2 * hx2 - ha1 * hy1 - ha2 * hy2;
      hx2 = hx1;
      hx1 = yS;
      hy2 = hy1;
      hy1 = yH;

      sumSq += yH * yH;
    }

    stShelf.x1 = sx1; stShelf.x2 = sx2; stShelf.y1 = sy1; stShelf.y2 = sy2;
    stHp.x1 = hx1; stHp.x2 = hx2; stHp.y1 = hy1; stHp.y2 = hy2;
    return sumSq;
  }

  // Pure CPU DSP stage (runs cleanly inside Web Worker OR main-thread fallback)
  function runDecodedPcmAnalysis(chL, chR, params, onProgress) {
    const t0 = params.startTime ?? performance.now();
    const sr = params.sampleRate;
    const duration = params.duration;
    const numberOfChannels = params.numberOfChannels || 2;
    const parsedHeader = params.headerMeta || {};
    const fileName = params.fileName || "";
    const fileBytes = params.fileBytes || 0;
    const scanFftSize = sanitizeFftSize(params.fftSize || DEFAULT_FFT_SIZE);
    const fftTables = getFftTables(scanFftSize);
    const len = chL.length;
    const isStereo = Boolean(chR && chR !== chL);
    const right = isStereo ? chR : chL;

    if (onProgress) onProgress(18, "True Peak, DR14 & Stereo Phase");

    // Pass 1: Stereo Peaks, RMS, 4x True Peak, Phase Correlation & DR14
    let sumSqL = 0;
    let sumSqR = 0;
    let sumLR = 0;
    let peakL = 0;
    let peakR = 0;

    for (let i = 0; i < len; i++) {
      const l = chL[i];
      const r = right[i];
      const al = l < 0 ? -l : l;
      const ar = r < 0 ? -r : r;
      if (al > peakL) peakL = al;
      if (ar > peakR) peakR = ar;
      sumSqL += l * l;
      sumSqR += r * r;
      sumLR += l * r;
    }

    const tpAbs = isStereo
      ? Math.max(estimateTruePeakAbs(chL), estimateTruePeakAbs(right))
      : estimateTruePeakAbs(chL);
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
    const dr14Db = computeDr14Offline(chL, right, sr);
    const crestDb =
      dr14Db !== null ? dr14Db : rmsDbfs > -80 ? Math.max(0, peakDbfs - rmsDbfs) : null;
    const denom = Math.sqrt(sumSqL * sumSqR);
    const phaseCorr = denom > 1e-9 ? Math.max(-1, Math.min(1, sumLR / denom)) : null;

    if (onProgress) onProgress(32, "Zero-Pad Bit-Depth");
    const bitCheck = analyzeBitDepthFromDecoded(chL, right, parsedHeader, sr);

    if (onProgress) onProgress(42, "EBU R128 K-Weighting");
    // Streaming K-Weighting pass (0 extra PCM copies — cuts peak Worker RAM by 50%)
    const shelfC = makeKWeightingShelfCoeffs(sr);
    const hpC = makeKWeightingHpCoeffs(sr);
    const stShelfL = createBiquadState();
    const stHpL = createBiquadState();
    const stShelfR = createBiquadState();
    const stHpR = createBiquadState();

    const hop = Math.max(1, Math.round(sr * 0.1)); // 100 ms hop
    const numHops = Math.floor(len / hop);
    const hopPowers = new Float64Array(numHops);
    for (let h = 0; h < numHops; h++) {
      const start = h * hop;
      const end = start + hop;
      const sL = computeKWeightedHopSumSq(chL, start, end, shelfC, hpC, stShelfL, stHpL);
      const sR = isStereo
        ? computeKWeightedHopSumSq(right, start, end, shelfC, hpC, stShelfR, stHpR)
        : sL;
      hopPowers[h] = (sL + sR) / hop;
    }

    const blocks400 = [];
    let maxMomPower = 0;
    for (let h = 0; h <= numHops - 4; h++) {
      const z400 = (hopPowers[h] + hopPowers[h + 1] + hopPowers[h + 2] + hopPowers[h + 3]) * 0.25;
      blocks400.push(z400);
      if (z400 > maxMomPower) maxMomPower = z400;
    }
    const integratedLufs = computeGatedIntegratedLufs(blocks400);
    const maxMomentaryLufs = maxMomPower > 1e-10 ? -0.691 + 10 * Math.log10(maxMomPower) : null;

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

    if (onProgress) onProgress(58, `FFT ${scanFftSize}-pt`);

    // Pass 2: 540-column x 204-bin Full-Track Stereo L/R + Mid/Side FFT Spectrogram & Spectra
    const NUM_COLS = 540;
    const WF_BINS = 204;
    const SPECTRUM_BINS = 128;
    const binCount = scanFftSize >> 1;

    const fullMaxHoldLR = new Float32Array(binCount).fill(-140);
    const fullMaxHoldMid = new Float32Array(binCount).fill(-140);
    const fullMaxHoldSide = new Float32Array(binCount).fill(-140);

    const fullAvgAccumLR = new Float64Array(binCount);
    const fullAvgAccumMid = new Float64Array(binCount);
    const fullAvgAccumSide = new Float64Array(binCount);

    const fullPowerAccumLR = new Float64Array(binCount);
    const fullPowerAccumMid = new Float64Array(binCount);
    const fullPowerAccumSide = new Float64Array(binCount);

    let activeSlices = 0;

    const reL = new Float32Array(scanFftSize);
    const imL = new Float32Array(scanFftSize);
    const reR = isStereo ? new Float32Array(scanFftSize) : null;
    const imR = isStereo ? new Float32Array(scanFftSize) : null;

    const sliceDbLR = new Float32Array(binCount);
    const sliceDbMid = new Float32Array(binCount);
    const sliceDbSide = new Float32Array(binCount);

    const slicePowLR = new Float64Array(binCount);
    const slicePowMid = new Float64Array(binCount);
    const slicePowSide = new Float64Array(binCount);

    const colMaxDbLR = new Float32Array(binCount);
    const colMaxDbMid = new Float32Array(binCount);
    const colMaxDbSide = new Float32Array(binCount);

    const wfColsLR = new Array(NUM_COLS);
    const wfColsMid = new Array(NUM_COLS);
    const wfColsSide = new Array(NUM_COLS);

    const invN = 1 / scanFftSize;
    const invNSq = invN * invN;
    const hann = fftTables.hann;
    const binHz = sr / scanFftSize;
    const midStart = Math.min(binCount - 1, Math.floor(300 / binHz));
    const midEnd = Math.min(binCount - 1, Math.max(midStart, Math.floor(5000 / binHz)));

    // Multi-slice transient oversampling for shorter FFT windows (512/1024/2048-pt)
    const maxStart = Math.max(0, len - scanFftSize);
    const subSlices = scanFftSize <= 1024 ? 3 : scanFftSize <= 2048 ? 2 : 1;

    for (let c = 0; c < NUM_COLS; c++) {
      if (subSlices > 1) {
        colMaxDbLR.fill(-140);
        colMaxDbMid.fill(-140);
        colMaxDbSide.fill(-140);
      }

      for (let s = 0; s < subSlices; s++) {
        const frac = (c + (s + 0.5) / subSlices) / NUM_COLS;
        const offset = Math.max(0, Math.min(maxStart, Math.floor(frac * Math.max(1, maxStart))));

        for (let i = 0; i < scanFftSize; i++) {
          const idx = offset + i;
          reL[i] = (idx < len ? chL[idx] : 0) * hann[i];
          imL[i] = 0;
        }
        runRadix2Fft(reL, imL, scanFftSize, fftTables);

        if (isStereo) {
          for (let i = 0; i < scanFftSize; i++) {
            const idx = offset + i;
            reR[i] = (idx < len ? right[idx] : 0) * hann[i];
            imR[i] = 0;
          }
          runRadix2Fft(reR, imR, scanFftSize, fftTables);

          // Exact linear complex Mid = 0.5*(L+R) & Side = 0.5*(L-R) derived directly from L/R FFTs
          for (let b = 0; b < binCount; b++) {
            const lRe = reL[b];
            const lIm = imL[b];
            const rRe = reR[b];
            const rIm = imR[b];

            const pwrL = (lRe * lRe + lIm * lIm) * invNSq;
            const pwrR = (rRe * rRe + rIm * rIm) * invNSq;
            slicePowLR[b] = pwrL > pwrR ? pwrL : pwrR;

            const mRe = 0.5 * (lRe + rRe);
            const mIm = 0.5 * (lIm + rIm);
            slicePowMid[b] = (mRe * mRe + mIm * mIm) * invNSq;

            const sRe = 0.5 * (lRe - rRe);
            const sIm = 0.5 * (lIm - rIm);
            slicePowSide[b] = (sRe * sRe + sIm * sIm) * invNSq;
          }
        } else {
          for (let b = 0; b < binCount; b++) {
            const pwr = (reL[b] * reL[b] + imL[b] * imL[b]) * invNSq;
            slicePowLR[b] = pwr;
            slicePowMid[b] = pwr;
            slicePowSide[b] = 0;
          }
        }

        let sliceMidPeak = -160;
        for (let b = 0; b < binCount; b++) {
          const pLR = slicePowLR[b];
          const pM = slicePowMid[b];
          const pS = slicePowSide[b];

          const dbLR = pLR > 1e-14 ? 10 * Math.log10(pLR) : -140;
          const dbM = pM > 1e-14 ? 10 * Math.log10(pM) : -140;
          const dbS = pS > 1e-14 ? 10 * Math.log10(pS) : -140;

          sliceDbLR[b] = dbLR;
          sliceDbMid[b] = dbM;
          sliceDbSide[b] = dbS;

          if (subSlices > 1) {
            if (dbLR > colMaxDbLR[b]) colMaxDbLR[b] = dbLR;
            if (dbM > colMaxDbMid[b]) colMaxDbMid[b] = dbM;
            if (dbS > colMaxDbSide[b]) colMaxDbSide[b] = dbS;
          }
          if (b >= midStart && b <= midEnd && dbLR > sliceMidPeak) {
            sliceMidPeak = dbLR;
          }
        }

        if (sliceMidPeak > -64) {
          activeSlices += 1;
          for (let b = 0; b < binCount; b++) {
            const dbLR = sliceDbLR[b];
            const dbM = sliceDbMid[b];
            const dbS = sliceDbSide[b];

            if (dbLR > fullMaxHoldLR[b]) fullMaxHoldLR[b] = dbLR;
            if (dbM > fullMaxHoldMid[b]) fullMaxHoldMid[b] = dbM;
            if (dbS > fullMaxHoldSide[b]) fullMaxHoldSide[b] = dbS;

            fullAvgAccumLR[b] += dbLR;
            fullAvgAccumMid[b] += dbM;
            fullAvgAccumSide[b] += dbS;

            fullPowerAccumLR[b] += slicePowLR[b];
            fullPowerAccumMid[b] += slicePowMid[b];
            fullPowerAccumSide[b] += slicePowSide[b];
          }
        }
      }

      wfColsLR[c] = downsampleForCanvas(subSlices > 1 ? colMaxDbLR : sliceDbLR, WF_BINS);
      wfColsMid[c] = downsampleForCanvas(subSlices > 1 ? colMaxDbMid : sliceDbMid, WF_BINS);
      wfColsSide[c] = downsampleForCanvas(subSlices > 1 ? colMaxDbSide : sliceDbSide, WF_BINS);

      if (onProgress && c > 0 && c % 45 === 0) {
        const pct = Math.min(97, 58 + Math.round((c / NUM_COLS) * 39));
        onProgress(pct, `FFT ${scanFftSize}-pt`);
      }
    }

    const buildModeBundle = (maxHoldArr, avgAccumArr, powAccumArr, wfColsArr) => {
      const avgSpecArr = new Float32Array(binCount);
      const rmsSpecArr = new Float32Array(binCount);
      if (activeSlices > 0) {
        const invSlices = 1 / activeSlices;
        for (let b = 0; b < binCount; b++) {
          avgSpecArr[b] = avgAccumArr[b] * invSlices;
          const avgPwr = powAccumArr[b] * invSlices;
          rmsSpecArr[b] = avgPwr > 1e-14 ? 10 * Math.log10(avgPwr) : -140;
        }
      } else {
        avgSpecArr.fill(-140);
        rmsSpecArr.fill(-140);
      }
      const cRes = detectCutoffHz(maxHoldArr, sr, scanFftSize, avgSpecArr);
      return {
        cutoffHz: cRes.cutoffHz,
        isBrickwall: cRes.isBrickwall,
        refDb: cRes.refDb,
        liveBins: downsampleForCanvas(rmsSpecArr, SPECTRUM_BINS),
        maxBins: downsampleForCanvas(maxHoldArr, SPECTRUM_BINS),
        logLiveBins: computeLog31Bins(rmsSpecArr, sr, scanFftSize),
        logMaxBins: computeLog31Bins(maxHoldArr, sr, scanFftSize),
        wfCols: wfColsArr,
      };
    };

    const modeLR = buildModeBundle(fullMaxHoldLR, fullAvgAccumLR, fullPowerAccumLR, wfColsLR);
    const modeMid = buildModeBundle(fullMaxHoldMid, fullAvgAccumMid, fullPowerAccumMid, wfColsMid);
    const modeSide = buildModeBundle(fullMaxHoldSide, fullAvgAccumSide, fullPowerAccumSide, wfColsSide);
    const scanMs = Math.round(performance.now() - t0);
    const avgKbps = duration > 0.2 ? Math.round((fileBytes * 8) / duration / 1000) : 0;
    const r1 = (v) => (v !== null && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

    if (onProgress) onProgress(100, "Done");

    return {
      ok: true,
      fullScan: true,
      tabId: params.tabId ?? null,
      fileName,
      fileBytes,
      avgKbps,
      codec: parsedHeader.codec || inferCodecFromName(fileName),
      codecVerified: Boolean(parsedHeader.codecVerified),
      container: parsedHeader.container || "",
      nativeSampleRate: parsedHeader.sampleRate || sr,
      nativeBitDepth: bitCheck.declaredBitDepth || parsedHeader.bitDepth || 0,
      effectiveBitDepth: bitCheck.effectiveBitDepth || 0,
      isZeroPadded: Boolean(bitCheck.isZeroPadded),
      bitDepthSource: bitCheck.bitDepthSource || "",
      nativeChannels: parsedHeader.channels || numberOfChannels,
      nativeMd5: parsedHeader.md5 || "",
      nativeVendor: parsedHeader.vendor || "",
      tagTitle: parsedHeader.tagTitle || "",
      tagArtist: parsedHeader.tagArtist || "",
      tagAlbum: parsedHeader.tagAlbum || "",
      fftSize: scanFftSize,
      sampleRate: sr,
      nyquist: sr / 2,
      duration: Number(duration.toFixed(2)),
      activeSeconds: Number(duration.toFixed(1)),
      scanMs,
      cutoffHz: modeLR.cutoffHz,
      isBrickwall: modeLR.isBrickwall,
      refDb: modeLR.refDb,
      liveBins: modeLR.liveBins,
      maxBins: modeLR.maxBins,
      logLiveBins: modeLR.logLiveBins,
      logMaxBins: modeLR.logMaxBins,
      wfCols: modeLR.wfCols,
      modes: {
        lr: modeLR,
        mid: modeMid,
        side: modeSide,
      },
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

  async function decodeAtNativeSampleRate(arrayBuffer, nativeSampleRate) {
    // Decode at full native Hi-Res sample rate (up to 384 kHz) with zero RAM caps or downsampling.
    const preferredSr =
      nativeSampleRate >= 8000 && nativeSampleRate <= 384000 ? nativeSampleRate : 48000;

    // Validate OfflineAudioContext rate support before decodeAudioData detaches the buffer
    let offCtx;
    try {
      offCtx = new OfflineAudioContext(2, 1, preferredSr);
    } catch {
      offCtx = new OfflineAudioContext(2, 1, 48000);
    }

    return await offCtx.decodeAudioData(arrayBuffer);
  }

  // Dedicated Web Worker pool for zero-lag background DSP
  let dspWorker = null;
  let workerBroken = false;
  let nextWorkerJobId = 1;
  const workerJobs = new Map();

  function getDspWorker() {
    if (workerBroken || typeof Worker === "undefined") return null;
    if (dspWorker) return dspWorker;
    try {
      const workerUrl =
        typeof chrome !== "undefined" && chrome.runtime?.getURL
          ? chrome.runtime.getURL("dsp_worker.js")
          : "dsp_worker.js";
      dspWorker = new Worker(workerUrl);
      dspWorker.onmessage = (e) => {
        const msg = e.data;
        if (!msg || msg.jobId == null) return;
        const job = workerJobs.get(msg.jobId);
        if (!job) return;
        if (msg.type === "PROGRESS") {
          if (job.onProgress) job.onProgress(msg.percent, msg.stage);
        } else if (msg.type === "RESULT") {
          workerJobs.delete(msg.jobId);
          job.resolve(msg.result);
        } else if (msg.type === "ERROR") {
          workerJobs.delete(msg.jobId);
          job.reject(new Error(msg.error || "DSP worker error"));
        }
      };
      dspWorker.onerror = (err) => {
        workerBroken = true;
        for (const job of workerJobs.values()) {
          job.reject(new Error(err?.message || "DSP worker crashed"));
        }
        workerJobs.clear();
        try {
          dspWorker.terminate();
        } catch {
          // Ignore
        }
        dspWorker = null;
      };
      return dspWorker;
    } catch {
      workerBroken = true;
      return null;
    }
  }

  function runPcmInWorker(chL, chR, params, onProgress) {
    return new Promise((resolve, reject) => {
      const worker = getDspWorker();
      if (!worker) {
        reject(new Error("Worker unavailable"));
        return;
      }

      const jobId = nextWorkerJobId++;
      workerJobs.set(jobId, { resolve, reject, onProgress });

      // Copy into standalone transferable buffers (AudioBuffer channel views may share memory)
      const leftCopy = new Float32Array(chL);
      const isStereo = Boolean(chR && chR !== chL);
      const rightCopy = isStereo ? new Float32Array(chR) : null;
      const transfers = rightCopy ? [leftCopy.buffer, rightCopy.buffer] : [leftCopy.buffer];

      worker.postMessage(
        {
          jobId,
          chLBuffer: leftCopy.buffer,
          chRBuffer: rightCopy ? rightCopy.buffer : null,
          params,
        },
        transfers
      );
    });
  }

  // Full offline analysis for file:// Scan Full & Drag-and-Drop (Web Worker accelerated)
  async function analyzeAudioArrayBuffer(arrayBuffer, options = {}) {
    const t0 = performance.now();
    const fileName = options.fileName || "";
    const fileBytes = arrayBuffer.byteLength;
    const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;

    if (onProgress) onProgress(5, "Parsing header");
    const parsedHeader = parseAudioHeader(arrayBuffer, fileName);
    const nativeSampleRate = options.nativeSampleRate || parsedHeader.sampleRate || 0;

    if (onProgress) onProgress(12, "Decoding audio");
    const audioBuffer = await decodeAtNativeSampleRate(arrayBuffer, nativeSampleRate);

    const chL = audioBuffer.getChannelData(0);
    const chR = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : chL;
    const params = {
      tabId: options.tabId ?? null,
      fileName,
      fileBytes,
      fftSize: sanitizeFftSize(options.fftSize || DEFAULT_FFT_SIZE),
      sampleRate: audioBuffer.sampleRate,
      duration: audioBuffer.duration,
      numberOfChannels: audioBuffer.numberOfChannels,
      headerMeta: parsedHeader,
    };

    try {
      const res = await runPcmInWorker(chL, chR, params, onProgress);
      res.scanMs = Math.round(performance.now() - t0);
      return res;
    } catch {
      // Fallback to in-thread DSP if Worker is unavailable
      return runDecodedPcmAnalysis(chL, chR, { ...params, startTime: t0 }, onProgress);
    }
  }

  globalThis.AudioAnalyzer = {
    DEFAULT_FFT_SIZE,
    VALID_FFT_SIZES,
    VALID_CHANNEL_MODES,
    ISO_31_BANDS,
    DEFAULT_PREFS,
    sanitizeFftSize,
    sanitizeChannelMode,
    sanitizePrefs,
    loadPrefs,
    savePrefs,
    percentile,
    extractUrlExtension,
    inferCodecFromName,
    shortenVendor,
    parseAudioHeader,
    analyzeBitDepthFromDecoded,
    estimateTruePeakAbs,
    computeGatedIntegratedLufs,
    computeLraLu,
    EbuR128Tracker,
    computeDr14Offline,
    Dr14Tracker,
    createKWeightingNodes,
    detectCutoffHz,
    downsampleForCanvas,
    downsampleToArray,
    computeLog31Bins,
    computeLog31ToArray,
    resampleMaxHold,
    formatBitDepthLabel,
    formatSpecSummary,
    runDecodedPcmAnalysis,
    analyzeAudioArrayBuffer,
  };
})();
