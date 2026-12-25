// Lossless, zero-dependency AIFF / AIFF-C -> WAV converter for universal browser & Tauri playback.
// Supports 8-bit, 16-bit, 24-bit, 32-bit PCM (AIFF Big-Endian, AIFC NONE/twos/sowt/fl32).

const AIFF_EXT_RE = /\.aiff?$/i;

export function isAiffFileName(name = '') {
  return AIFF_EXT_RE.test(String(name));
}

function readTag(view, offset) {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
}

// Decode 80-bit IEEE 754 extended precision float (used for AIFF sample rate)
function readExtended80(view, offset) {
  const expAndSign = view.getUint16(offset, false);
  const sign = (expAndSign & 0x8000) ? -1 : 1;
  const exponent = expAndSign & 0x7fff;
  const hiMant = view.getUint32(offset + 2, false);
  const loMant = view.getUint32(offset + 6, false);

  if (exponent === 0 && hiMant === 0 && loMant === 0) return 0;
  if (exponent === 0x7fff) return NaN;

  const mantissa = hiMant * Math.pow(2, -31) + loMant * Math.pow(2, -63);
  return sign * mantissa * Math.pow(2, exponent - 16383);
}

export function isAiffArrayBuffer(buffer) {
  if (!buffer || buffer.byteLength < 12) return false;
  const view = new DataView(buffer);
  const form = readTag(view, 0);
  const type = readTag(view, 8);
  return form === 'FORM' && (type === 'AIFF' || type === 'AIFC');
}

export function aiffBufferToWavBlob(buffer) {
  const view = new DataView(buffer);
  if (!isAiffArrayBuffer(buffer)) {
    throw new Error('Not a valid AIFF/AIFC file');
  }

  const formType = readTag(view, 8);
  let offset = 12;
  const len = buffer.byteLength;

  let numChannels = 0;
  let numSampleFrames = 0;
  let sampleSize = 0;
  let sampleRate = 44100;
  let compression = 'NONE';
  let ssndDataStart = -1;
  let ssndDataLen = 0;

  while (offset + 8 <= len) {
    const chunkId = readTag(view, offset);
    const chunkSize = view.getUint32(offset + 4, false);
    const dataStart = offset + 8;

    if (chunkId === 'COMM' && dataStart + 18 <= len) {
      numChannels = view.getInt16(dataStart, false);
      numSampleFrames = view.getUint32(dataStart + 2, false);
      sampleSize = view.getInt16(dataStart + 6, false);
      sampleRate = Math.round(readExtended80(view, dataStart + 8));
      if (formType === 'AIFC' && chunkSize >= 22 && dataStart + 22 <= len) {
        compression = readTag(view, dataStart + 18);
      }
    } else if (chunkId === 'SSND' && dataStart + 8 <= len) {
      const ssndOffset = view.getUint32(dataStart, false);
      ssndDataStart = dataStart + 8 + ssndOffset;
      ssndDataLen = Math.max(0, Math.min(chunkSize - 8 - ssndOffset, len - ssndDataStart));
    }

    // AIFF chunks are padded to an even byte boundary
    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  if (numChannels <= 0 || sampleSize <= 0 || ssndDataStart < 0) {
    throw new Error('Incomplete AIFF chunks (missing COMM or SSND)');
  }

  const bytesPerSample = Math.ceil(sampleSize / 8);
  const compLower = compression.toLowerCase();
  const isFloat = compLower === 'fl32';
  const isLittleEndian = compLower === 'sowt';

  if (!['none', 'twos', 'sowt', 'fl32'].includes(compLower)) {
    throw new Error(`Unsupported compressed AIFF codec: ${compression}`);
  }

  const expectedDataBytes = numSampleFrames * numChannels * bytesPerSample;
  const pcmByteLen = Math.min(ssndDataLen, expectedDataBytes > 0 ? expectedDataBytes : ssndDataLen);
  const outBuf = new ArrayBuffer(44 + pcmByteLen);
  const outView = new DataView(outBuf);
  const outBytes = new Uint8Array(outBuf);
  const srcBytes = new Uint8Array(buffer, ssndDataStart, pcmByteLen);

  // Write standard 44-byte RIFF/WAVE header
  const writeStr = (pos, str) => {
    for (let i = 0; i < str.length; i++) outView.setUint8(pos + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  outView.setUint32(4, 36 + pcmByteLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  outView.setUint32(16, 16, true); // PCM fmt chunk size
  outView.setUint16(20, isFloat ? 3 : 1, true); // 1 = PCM, 3 = IEEE Float
  outView.setUint16(22, numChannels, true);
  outView.setUint32(24, sampleRate || 44100, true);
  outView.setUint32(28, (sampleRate || 44100) * numChannels * bytesPerSample, true);
  outView.setUint16(32, numChannels * bytesPerSample, true);
  outView.setUint16(34, bytesPerSample * 8, true);
  writeStr(36, 'data');
  outView.setUint32(40, pcmByteLen, true);

  // Copy & endian-swap PCM samples into WAV data section
  const dst = outBytes.subarray(44);
  if (bytesPerSample === 1) {
    // AIFF 8-bit is signed; WAV 8-bit is unsigned
    for (let i = 0; i < pcmByteLen; i++) {
      dst[i] = srcBytes[i] ^ 0x80;
    }
  } else if (isLittleEndian) {
    // AIFC 'sowt' is already Little-Endian PCM
    dst.set(srcBytes);
  } else if (bytesPerSample === 2) {
    for (let i = 0; i + 1 < pcmByteLen; i += 2) {
      dst[i] = srcBytes[i + 1];
      dst[i + 1] = srcBytes[i];
    }
  } else if (bytesPerSample === 3) {
    for (let i = 0; i + 2 < pcmByteLen; i += 3) {
      dst[i] = srcBytes[i + 2];
      dst[i + 1] = srcBytes[i + 1];
      dst[i + 2] = srcBytes[i];
    }
  } else if (bytesPerSample === 4) {
    for (let i = 0; i + 3 < pcmByteLen; i += 4) {
      dst[i] = srcBytes[i + 3];
      dst[i + 1] = srcBytes[i + 2];
      dst[i + 2] = srcBytes[i + 1];
      dst[i + 3] = srcBytes[i];
    }
  } else {
    throw new Error(`Unsupported AIFF bit depth: ${sampleSize}-bit`);
  }

  return new Blob([outBuf], { type: 'audio/wav' });
}
