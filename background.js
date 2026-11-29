let activeFftTabId = null;
const activeUiPorts = new Set();

// Cache HTTP headers & HLS manifest metadata per tab for Non-MSE audio streams
// tabId -> Map<urlKey, { contentType, totalBytes, icyBr, codecOverride, firstSeenAt }>
const tabDirectMediaMeta = new Map();
const fetchedHlsUrls = new Set();

// Cache exact byte size + parsed native header metadata for local file:// URLs
// url -> { size, sampleRate, bitDepth, channels, md5 } | "pending"
const localFileMetaCache = new Map();

function formatBadge(kbps) {
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)}M`;
  return `${kbps}k`;
}

function getBadgeColor(codec, avgKbps) {
  const c = (codec || "").toUpperCase();
  if (c === "FLAC" || c === "WAV" || c === "ALAC" || c === "AIFF" || avgKbps >= 500) return "#16a34a";
  if ((c === "OPUS" && avgKbps >= 115) || avgKbps >= 220) return "#2563eb";
  return "#d97706";
}

function normalizeUrlKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl || "";
  }
}

function inferCodecFromMimeOrUrl(contentType, url) {
  // 1. Check explicit HTTP MIME type / codec string first (never match folder names)
  const mime = String(contentType || "").toLowerCase();
  if (mime) {
    if (mime.includes("opus")) return "Opus";
    if (mime.includes("flac")) return "FLAC";
    if (mime.includes("alac")) return "ALAC";
    if (mime.includes("vorbis")) return "Vorbis";
    if (mime.includes("mp4a.40.5")) return "HE-AAC";
    if (mime.includes("mp4a") || mime.includes("aac")) return "AAC";
    if (mime.includes("mpegurl")) return "HLS";
    if (mime.includes("mpeg") || mime.includes("mp3")) return "MP3";
    if (mime.includes("wav") || mime.includes("pcm")) return "WAV";
    if (mime.includes("aiff")) return "AIFF";
    if (mime.includes("ogg")) return "Vorbis";
  }

  // 2. Fallback strictly to the final filename extension (ignores parent folder names like /FLAC/)
  return inferCodecFromName(url);
}

function getTabMetaMap(tabId) {
  let map = tabDirectMediaMeta.get(tabId);
  if (!map) {
    map = new Map();
    tabDirectMediaMeta.set(tabId, map);
  }
  return map;
}

const utf8Decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;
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
      } else if (chunkId === "data" && audioFormat === 1 && bitDepth >= 16) {
        pcmCheck = inspectWavPcmBitDepth(view, offset, chunkSize, bitDepth);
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

// Resolve exact file size + native FLAC/WAV header metadata for local file:// URLs
function resolveLocalFileMeta(url, tabId) {
  if (!url || !url.startsWith("file://")) return null;
  const cached = localFileMetaCache.get(url);
  if (cached && cached !== "pending") return cached;
  if (cached === "pending") return null;

  localFileMetaCache.set(url, "pending");
  fetch(url)
    .then(async (resp) => {
      const blob = await resp.blob();
      const size = blob && blob.size > 0 ? blob.size : 0;
      let header = null;
      try {
        const headBuf = await blob.slice(0, 1048576).arrayBuffer();
        header = parseAudioHeader(headBuf, url);
      } catch {
        // Ignore header parse errors
      }

      const meta = {
        size,
        codec: header?.codec || "",
        codecVerified: Boolean(header?.codecVerified),
        container: header?.container || "",
        sampleRate: header?.sampleRate || 0,
        bitDepth: header?.bitDepth || 0,
        effectiveBitDepth: header?.effectiveBitDepth || 0,
        isZeroPadded: Boolean(header?.isZeroPadded),
        channels: header?.channels || 0,
        md5: header?.md5 || "",
        vendor: header?.vendor || "",
        tagTitle: header?.tagTitle || "",
        tagArtist: header?.tagArtist || "",
        tagAlbum: header?.tagAlbum || "",
      };
      localFileMetaCache.set(url, meta);

      // Immediately patch stored telemetry for this tab if present (including verified codec)
      if (tabId != null) {
        const key = `tab_${tabId}`;
        chrome.storage.session.get(key, (res) => {
          const existing = res[key];
          if (!existing || existing.srcUrl !== url) return;
          const dur = existing.lastDeltaSec || 0;
          const kbps =
            size > 0 && dur > 0.5 ? Math.round((size * 8) / dur / 1000) : existing.avgKbps;
          const resolvedCodec =
            meta.codecVerified && meta.codec ? meta.codec : existing.codec;
          const resolvedMime =
            meta.codecVerified && meta.codec
              ? `local/${meta.codec.toLowerCase()}`
              : existing.mimeType;
          const updated = {
            ...existing,
            codec: resolvedCodec,
            codecVerified: meta.codecVerified || Boolean(existing.codecVerified),
            mimeType: resolvedMime,
            lastChunkBytes: size || existing.lastChunkBytes,
            avgKbps: kbps,
            instantKbps: kbps,
            peakKbps: Math.max(existing.peakKbps || 0, kbps),
            trackTitle: meta.tagTitle || existing.trackTitle || "",
            trackArtist: meta.tagArtist || existing.trackArtist || "",
            nativeSampleRate: meta.sampleRate,
            nativeBitDepth: meta.bitDepth,
            effectiveBitDepth: meta.effectiveBitDepth || existing.effectiveBitDepth || 0,
            isZeroPadded: meta.isZeroPadded || Boolean(existing.isZeroPadded),
            nativeChannels: meta.channels,
            nativeMd5: meta.md5,
            nativeVendor: meta.vendor || existing.nativeVendor || "",
            tagAlbum: meta.tagAlbum || existing.tagAlbum || "",
            updatedAt: Date.now(),
          };
          chrome.storage.session.set({ [key]: updated });
          if (kbps >= 8) {
            chrome.action.setBadgeText({ tabId, text: formatBadge(kbps) });
            chrome.action.setBadgeBackgroundColor({
              tabId,
              color: getBadgeColor(updated.codec, kbps),
            });
          }
        });
      }
    })
    .catch(() => {
      localFileMetaCache.set(url, {
        size: 0,
        sampleRate: 0,
        bitDepth: 0,
        channels: 0,
        md5: "",
      });
    });

  return null;
}

// Parse HLS .m3u8 playlist to extract highest variant BANDWIDTH & CODECS
async function inspectHlsPlaylist(tabId, url) {
  if (fetchedHlsUrls.has(url)) return;
  fetchedHlsUrls.add(url);
  if (fetchedHlsUrls.size > 200) fetchedHlsUrls.clear();

  try {
    const resp = await fetch(url, { credentials: "omit" });
    if (!resp.ok) return;
    const text = await resp.text();
    const lines = text.split(/\r?\n/);

    let bestBandwidth = 0;
    let bestCodecs = "";
    for (const line of lines) {
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
        const codecMatch = line.match(/CODECS="([^"]+)"/i);
        const bw = bwMatch ? Number(bwMatch[1]) : 0;
        if (bw > bestBandwidth) {
          bestBandwidth = bw;
          bestCodecs = codecMatch ? codecMatch[1] : "";
        }
      }
    }

    if (bestBandwidth > 0) {
      const kbps = Math.round(bestBandwidth / 1000);
      const codec = bestCodecs ? inferCodecFromMimeOrUrl(bestCodecs, "") : "HLS";
      const map = getTabMetaMap(tabId);
      map.set("__HLS_LATEST__", {
        contentType: bestCodecs
          ? `application/vnd.apple.mpegurl; codecs="${bestCodecs}"`
          : "application/vnd.apple.mpegurl",
        totalBytes: 0,
        icyBr: kbps,
        codecOverride: codec,
        firstSeenAt: Date.now(),
      });
    }
  } catch {
    // Ignore CORS or network failures on restricted playlists
  }
}

// Capture HTTP headers for Direct Audio & HLS streams
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || !details.responseHeaders) return;

    let contentType = "";
    let contentLength = 0;
    let contentRangeTotal = 0;
    let icyBr = 0;

    for (const h of details.responseHeaders) {
      const name = (h.name || "").toLowerCase();
      const val = h.value || "";
      if (name === "content-type") contentType = val;
      else if (name === "content-length") contentLength = Number(val) || 0;
      else if (name === "content-range") {
        const slashIdx = val.lastIndexOf("/");
        if (slashIdx !== -1) {
          const total = Number(val.slice(slashIdx + 1));
          if (Number.isFinite(total) && total > 0) contentRangeTotal = total;
        }
      } else if (name === "icy-br") {
        icyBr = Number(val) || 0;
      }
    }

    const lowerType = contentType.toLowerCase();
    const lowerUrl = details.url.toLowerCase();
    const isHls = lowerType.includes("mpegurl") || lowerUrl.includes(".m3u8");
    const isAudio =
      lowerType.startsWith("audio/") ||
      lowerType.includes("ogg") ||
      /\.(mp3|flac|ogg|oga|opus|webm|mka|m4a|aac|alac|wav|aiff|aif)(\?|#|$)/i.test(lowerUrl);

    if (!isAudio && !isHls) return;

    if (isHls) {
      inspectHlsPlaylist(details.tabId, details.url);
      return;
    }

    const totalBytes = contentRangeTotal || contentLength;
    const map = getTabMetaMap(details.tabId);
    const key = normalizeUrlKey(details.url);
    const prev = map.get(key);

    map.set(key, {
      contentType: contentType || prev?.contentType || "audio/unknown",
      totalBytes: Math.max(totalBytes, prev?.totalBytes || 0),
      icyBr: icyBr || prev?.icyBr || 0,
      firstSeenAt: prev?.firstSeenAt || Date.now(),
    });
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["responseHeaders", "extraHeaders"]
);

function notifyDashboard() {
  chrome.runtime
    .sendMessage({ target: "dashboard", type: "TABS_UPDATED" })
    .catch(() => {});
}

async function openOrFocusDashboard() {
  const dashUrl = chrome.runtime.getURL("dashboard.html");
  const existing = await chrome.tabs.query({ url: dashUrl });
  if (existing.length > 0 && existing[0].id != null) {
    await chrome.tabs.update(existing[0].id, { active: true });
    if (existing[0].windowId != null) {
      await chrome.windows.update(existing[0].windowId, { focused: true });
    }
    return;
  }
  await chrome.tabs.create({ url: dashUrl });
}

async function getAllAudioTabs() {
  const [tabs, sessionData] = await Promise.all([
    chrome.tabs.query({}),
    chrome.storage.session.get(null),
  ]);

  const results = [];
  for (const tab of tabs) {
    if (tab.id == null) continue;
    const telemetry = sessionData[`tab_${tab.id}`] || null;

    if (tab.audible || telemetry) {
      results.push({
        tabId: tab.id,
        windowId: tab.windowId,
        title: tab.title || "Untitled Tab",
        url: tab.url || "",
        favIconUrl: tab.favIconUrl || "",
        audible: Boolean(tab.audible),
        muted: Boolean(tab.mutedInfo?.muted),
        telemetry,
      });
    }
  }

  results.sort((a, b) => {
    if (a.audible !== b.audible) return a.audible ? -1 : 1;
    const ta = a.telemetry?.updatedAt || 0;
    const tb = b.telemetry?.updatedAt || 0;
    return tb - ta;
  });

  return results;
}

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: "Real-time FFT, LUFS, stereo phase, and offline full-track spectral analysis.",
  });
}

async function syncOffscreenUiActive() {
  if (!(await hasOffscreenDocument())) return;
  chrome.runtime
    .sendMessage({
      target: "offscreen",
      type: "OFFSCREEN_SET_UI_ACTIVE",
      active: activeUiPorts.size > 0,
    })
    .catch(() => {});
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "abp_ui_stream") return;
  activeUiPorts.add(port);
  syncOffscreenUiActive();
  port.onDisconnect.addListener(() => {
    activeUiPorts.delete(port);
    syncOffscreenUiActive();
  });
});

async function stopOffscreenCapture() {
  activeFftTabId = null;
  if (await hasOffscreenDocument()) {
    try {
      await chrome.runtime.sendMessage({
        target: "offscreen",
        type: "OFFSCREEN_STOP",
      });
    } catch {
      // Ignore if already closed
    }
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // Ignore if already closed
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== "background") return;

  if (message.type === "AUDIO_TELEMETRY" && sender.tab?.id != null) {
    const tabId = sender.tab.id;
    const data = { streamMode: "MSE", ...message.payload };
    const key = `tab_${tabId}`;

    chrome.storage.session.set({ [key]: data });
    chrome.action.setBadgeText({ tabId, text: formatBadge(data.avgKbps) });
    chrome.action.setBadgeBackgroundColor({
      tabId,
      color: getBadgeColor(data.codec, data.avgKbps),
    });
    return;
  }

  if (message.type === "AUDIO_DIRECT_MEDIA" && sender.tab?.id != null) {
    const tabId = sender.tab.id;
    const p = message.payload;
    const key = `tab_${tabId}`;

    chrome.storage.session.get(key, (res) => {
      const existing = res[key];
      if (existing && existing.streamMode === "MSE") return;

      const metaMap = tabDirectMediaMeta.get(tabId);
      const urlKey = normalizeUrlKey(p.src);
      const meta = metaMap?.get(urlKey) || metaMap?.get("__HLS_LATEST__") || null;

      const isLocalFile = p.src.startsWith("file://");
      const bgMeta = isLocalFile ? resolveLocalFileMeta(p.src, tabId) : null;
      const totalBytes =
        bgMeta?.size || p.exactBytes || meta?.totalBytes || p.transferSize || 0;

      const codec =
        (bgMeta?.codecVerified && bgMeta.codec) ||
        meta?.codecOverride ||
        inferCodecFromMimeOrUrl(meta?.contentType || "", p.src);
      const mimeType =
        meta?.contentType ||
        (isLocalFile ? `local/${codec.toLowerCase()}` : `direct/${codec.toLowerCase()}`);

      let kbps = 0;
      if (meta?.icyBr > 0) {
        kbps = Math.round(meta.icyBr);
      } else if (totalBytes > 0 && p.duration > 0.5) {
        kbps = Math.round((totalBytes * 8) / p.duration / 1000);
      } else if (p.transferSize > 0 && p.currentTime > 1.5) {
        kbps = Math.round((p.transferSize * 8) / p.currentTime / 1000);
      }

      if (kbps > 20000) kbps = 0;

      // Still show known codecs / local files even before byte size resolves
      if (kbps < 8 && codec === "Audio" && !isLocalFile) return;

      const isSameSrc = existing?.streamId === urlKey;
      const prevHist = isSameSrc && Array.isArray(existing.history) ? existing.history : [];
      const nextHist = kbps >= 8 ? [...prevHist.slice(-11), kbps] : prevHist;
      const peakKbps = isSameSrc ? Math.max(existing.peakKbps || 0, kbps) : kbps;
      const chunkCount = isSameSrc ? (existing.chunkCount || 0) + 1 : 1;

      const streamMode =
        meta?.codecOverride === "HLS" ? "HLS" : isLocalFile ? "LOCAL" : "DIRECT";

      const telemetry = {
        streamMode,
        streamId: urlKey,
        srcUrl: p.src,
        codec,
        codecVerified: Boolean(bgMeta?.codecVerified || existing?.codecVerified),
        mimeType,
        instantKbps: kbps,
        avgKbps: kbps,
        peakKbps,
        chunkCount,
        lastChunkBytes: totalBytes,
        lastDeltaSec: Number((p.duration || p.currentTime || 0).toFixed(2)),
        history: nextHist,
        trackTitle: bgMeta?.tagTitle || p.trackTitle || existing?.trackTitle || "",
        trackArtist: bgMeta?.tagArtist || p.trackArtist || existing?.trackArtist || "",
        host: p.host || "",
        nativeSampleRate: bgMeta?.sampleRate || existing?.nativeSampleRate || 0,
        nativeBitDepth: bgMeta?.bitDepth || existing?.nativeBitDepth || 0,
        effectiveBitDepth: bgMeta?.effectiveBitDepth || existing?.effectiveBitDepth || 0,
        isZeroPadded: Boolean(bgMeta?.isZeroPadded || existing?.isZeroPadded),
        nativeChannels: bgMeta?.channels || existing?.nativeChannels || 0,
        nativeMd5: bgMeta?.md5 || existing?.nativeMd5 || "",
        nativeVendor: bgMeta?.vendor || existing?.nativeVendor || "",
        tagAlbum: bgMeta?.tagAlbum || existing?.tagAlbum || "",
        updatedAt: Date.now(),
      };

      chrome.storage.session.set({ [key]: telemetry });
      chrome.action.setBadgeText({
        tabId,
        text: kbps >= 8 ? formatBadge(kbps) : codec.slice(0, 4).toUpperCase(),
      });
      chrome.action.setBadgeBackgroundColor({
        tabId,
        color: getBadgeColor(codec, kbps),
      });
    });
    return;
  }

  if (message.type === "TRACK_CHANGED" && sender.tab?.id != null) {
    const tabId = sender.tab.id;
    const key = `tab_${tabId}`;

    chrome.storage.session.get(key, (res) => {
      const existing = res[key];
      if (existing) {
        chrome.storage.session.set({
          [key]: {
            ...existing,
            trackTitle: message.payload.title,
            trackArtist: message.payload.artist,
          },
        });
      }
    });

    if (!message.payload.isInitial && activeFftTabId === tabId) {
      chrome.runtime
        .sendMessage({ target: "offscreen", type: "OFFSCREEN_RESET" })
        .catch(() => {});
    }
    return;
  }

  if (message.type === "OPEN_DASHBOARD") {
    openOrFocusDashboard().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "GET_ALL_AUDIO_TABS") {
    getAllAudioTabs().then((list) => sendResponse(list));
    return true;
  }

  if (message.type === "FOCUS_TAB") {
    (async () => {
      try {
        const tab = await chrome.tabs.update(message.tabId, { active: true });
        if (tab?.windowId != null) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        sendResponse({ ok: true });
      } catch {
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (message.type === "TOGGLE_MUTE_TAB") {
    (async () => {
      try {
        const tab = await chrome.tabs.get(message.tabId);
        await chrome.tabs.update(message.tabId, { muted: !tab.mutedInfo?.muted });
        notifyDashboard();
        sendResponse({ ok: true });
      } catch {
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (message.type === "GET_TAB_STATE") {
    const key = `tab_${message.tabId}`;
    chrome.storage.session.get(key, (result) => {
      sendResponse(result[key] || null);
    });
    return true;
  }

  if (message.type === "START_FFT") {
    (async () => {
      try {
        await ensureOffscreenDocument();
        activeFftTabId = message.tabId;
        const resp = await chrome.runtime.sendMessage({
          target: "offscreen",
          type: "OFFSCREEN_START",
          tabId: message.tabId,
          streamId: message.streamId,
          fftSize: message.fftSize || 4096,
        });
        sendResponse(resp || { ok: true });
      } catch (err) {
        activeFftTabId = null;
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === "STOP_FFT") {
    (async () => {
      await stopOffscreenCapture();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === "RESET_FFT") {
    chrome.runtime
      .sendMessage({ target: "offscreen", type: "OFFSCREEN_RESET" })
      .catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  if (message.type === "SET_FFT_SIZE") {
    (async () => {
      if (!(await hasOffscreenDocument())) {
        sendResponse({ ok: true, fftSize: message.fftSize || 4096 });
        return;
      }
      try {
        const resp = await chrome.runtime.sendMessage({
          target: "offscreen",
          type: "OFFSCREEN_SET_FFT_SIZE",
          fftSize: message.fftSize || 4096,
        });
        sendResponse(resp || { ok: true });
      } catch {
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (message.type === "GET_FFT_STATE") {
    (async () => {
      if (!(await hasOffscreenDocument())) {
        sendResponse({ capturing: false, tabId: null });
        return;
      }
      try {
        const state = await chrome.runtime.sendMessage({
          target: "offscreen",
          type: "OFFSCREEN_GET_STATE",
        });
        sendResponse(state || { capturing: false, tabId: null });
      } catch {
        sendResponse({ capturing: false, tabId: null });
      }
    })();
    return true;
  }

  if (message.type === "SCAN_FULL_TRACK") {
    (async () => {
      try {
        await ensureOffscreenDocument();
        const resp = await chrome.runtime.sendMessage({
          target: "offscreen",
          type: "OFFSCREEN_SCAN_FULL",
          tabId: message.tabId,
          url: message.url,
          nativeSampleRate: message.nativeSampleRate || 0,
          fftSize: message.fftSize || 4096,
        });
        if (resp?.ok && message.tabId != null) {
          const key = `tab_${message.tabId}`;
          chrome.storage.session.get(key, (res) => {
            const existing = res[key];
            if (!existing) return;
            const nextCodec =
              resp.codecVerified && resp.codec ? resp.codec : existing.codec;
            const nextMime =
              resp.codecVerified && resp.codec && existing.streamMode === "LOCAL"
                ? `local/${resp.codec.toLowerCase()}`
                : existing.mimeType;
            const updated = {
              ...existing,
              codec: nextCodec,
              codecVerified: Boolean(resp.codecVerified || existing.codecVerified),
              mimeType: nextMime,
              trackTitle: resp.tagTitle || existing.trackTitle || "",
              trackArtist: resp.tagArtist || existing.trackArtist || "",
              nativeBitDepth: resp.nativeBitDepth || existing.nativeBitDepth || 0,
              effectiveBitDepth: resp.effectiveBitDepth || existing.effectiveBitDepth || 0,
              isZeroPadded: Boolean(resp.isZeroPadded || existing.isZeroPadded),
              nativeVendor: resp.nativeVendor || existing.nativeVendor || "",
              tagAlbum: resp.tagAlbum || existing.tagAlbum || "",
              updatedAt: Date.now(),
            };
            chrome.storage.session.set({ [key]: updated });
            if (updated.avgKbps >= 8) {
              chrome.action.setBadgeBackgroundColor({
                tabId: message.tabId,
                color: getBadgeColor(updated.codec, updated.avgKbps),
              });
            }
          });
        }
        sendResponse(resp || { ok: false, error: "Empty response from scanner" });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    chrome.storage.session.remove(`tab_${tabId}`);
    tabDirectMediaMeta.delete(tabId);
    chrome.action.setBadgeText({ tabId, text: "" });
    if (activeFftTabId === tabId) {
      stopOffscreenCapture();
    }
    notifyDashboard();
    return;
  }

  if (
    changeInfo.audible !== undefined ||
    changeInfo.mutedInfo !== undefined ||
    changeInfo.title !== undefined
  ) {
    notifyDashboard();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(`tab_${tabId}`);
  tabDirectMediaMeta.delete(tabId);
  if (activeFftTabId === tabId) {
    stopOffscreenCapture();
  }
  notifyDashboard();
});
