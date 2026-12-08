// Bounded, random-access detection of the index metadata needed during an upload.
const MIB = 1024 * 1024;
const MAX_TAIL = 32 * MIB;
export const MATROSKA = { info: 0x1549a966, tracks: 0x1654ae6b, cues: 0x1c53bb6b };

export function uploadContainer(name) {
  if (/\.(mp4|m4v|mov)$/i.test(name)) return 'mp4';
  if (/\.(mkv|webm)$/i.test(name)) return 'mkv';
}

// EBML IDs retain their leading marker. Sizes and integer values do not.
function vint(bytes, at, id) {
  const first = bytes[at];
  if (!first) throw new Error('Invalid EBML integer');
  const length = Math.clz32(first) - 23;
  if (length > (id ? 4 : 8) || at + length > bytes.length) throw new Error('Invalid EBML integer length');
  let value = id ? first : first & (127 >> (length - 1));
  let unknown = !id && value === 127 >> (length - 1);
  for (let i = at + 1; i < at + length; i++) {
    value = value * 256 + bytes[i];
    unknown &&= bytes[i] === 255;
  }
  if (!unknown && !Number.isSafeInteger(value)) throw new Error('EBML integer too large');
  return { length, value, unknown };
}

export function ebmlElement(bytes, at, limit) {
  const id = vint(bytes, at, true);
  const size = vint(bytes, at + id.length, false);
  const body = at + id.length + size.length;
  const end = size.unknown ? limit : body + size.value;
  if (body > end || end > limit) throw new Error('Invalid EBML element size');
  return { id: id.value, body, end, unknown: size.unknown };
}

export function* ebmlChildren(bytes, start = 0, end = bytes.length) {
  for (let at = start; at < end;) {
    const element = ebmlElement(bytes, at, end);
    if (element.unknown) throw new Error('Unexpected unknown EBML element length');
    yield element;
    at = element.end;
  }
}

export function ebmlUint(bytes, { body, end }) {
  let value = 0;
  if (end - body > 8) throw new Error('Invalid EBML integer size');
  for (let at = body; at < end; at++) value = value * 256 + bytes[at];
  if (!Number.isSafeInteger(value)) throw new Error('EBML integer too large');
  return value;
}

async function mp4Layout(size, read) {
  let media = false;
  for (let at = 0, count = 0; at + 8 <= size && count < 128; count++) {
    const bytes = await read(at, Math.min(at + 16, size));
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const type = view.getUint32(4);
    if (!at && type !== 0x66747970) return;
    let length = view.getUint32(0);
    const header = length === 1 ? 16 : 8;
    if (length === 1) length = Number(view.getBigUint64(8));
    else if (!length) length = size - at;
    const end = at + length;
    if (!Number.isSafeInteger(end) || length < header || end > size) return;
    if (type === 0x6d6f6f76) {
      if (length > 64 * MIB || (media && size - at > MAX_TAIL)) return;
      return { index: { start: at, body: at + header, end }, tail: media ? at : undefined };
    }
    media ||= type === 0x6d646174;
    at = end;
  }
}

async function mkvLayout(size, read) {
  const elementAt = async (at, limit) => {
    const element = ebmlElement(await read(at, Math.min(at + 12, limit)), 0, limit - at);
    return { ...element, start: at, body: at + element.body, end: at + element.end };
  };
  const ebml = await elementAt(0, size);
  if (ebml.id !== 0x1a45dfa3 || ebml.unknown) return;
  const segment = await elementAt(ebml.end, size);
  if (segment.id !== 0x18538067) return;
  let info, tracks, cues, cueOffset, firstCluster;
  for (let at = segment.body, count = 0; at < segment.end && count < 128; count++) {
    const element = await elementAt(at, segment.end);
    if (element.id === 0x1f43b675) {
      firstCluster = at;
      break;
    }
    if (element.unknown) return;
    if (element.id === MATROSKA.info) info = element;
    if (element.id === MATROSKA.tracks) tracks = element;
    if (element.id === MATROSKA.cues) cues = element;
    if (element.id === 0x114d9b74 && element.end - element.body <= MIB) {
      const head = await read(element.body, element.end);
      for (const seek of ebmlChildren(head)) {
        if (seek.id !== 0x4dbb) continue;
        let id, offset;
        for (const field of ebmlChildren(head, seek.body, seek.end)) {
          if (field.id === 0x53ab) id = ebmlUint(head, field);
          if (field.id === 0x53ac) offset = ebmlUint(head, field);
        }
        if (id === MATROSKA.cues && offset !== undefined) cueOffset = segment.body + offset;
      }
    }
    at = element.end;
  }
  if (!info || !tracks || firstCluster === undefined) return;
  if (!cues && cueOffset >= firstCluster && cueOffset < segment.end && size - cueOffset <= MAX_TAIL) {
    cues = await elementAt(cueOffset, segment.end);
    if (cues.id !== MATROSKA.cues) return;
  }
  if (!cues || cues.unknown || cues.end - cues.start > MAX_TAIL) return;
  return { index: cues, info, tracks, segment, firstCluster, tail: cues.start > firstCluster ? cues.start : undefined };
}

/** `read` returns just the requested slice. Callers can defer reads of gaps or fall back to sequential upload. */
export function uploadIndexLayout(container, size, read) {
  return container === 'mp4' ? mp4Layout(size, read) : mkvLayout(size, read);
}

export async function uploadTailStart(file, signal) {
  const container = uploadContainer(file.name);
  if (!container || file.size <= 2 * MIB) return 0;
  try {
    const layout = await uploadIndexLayout(container, file.size, async (start, end) => {
      signal?.throwIfAborted();
      return new Uint8Array(await file.slice(start, end).arrayBuffer());
    });
    return layout?.tail ? Math.max(0, Math.floor((layout.tail - 2 * MIB) / 65536) * 65536) : 0;
  } catch (error) {
    signal?.throwIfAborted();
    return 0;
  }
}

/** Bytes read from each place a file's fingerprint samples. */
const FINGERPRINT_SAMPLE = MIB;
const FINGERPRINT = /^v1:[0-9]{1,16}:[a-f0-9]{64}$/;

/** Whether `value` is a fingerprint uploadFingerprint() made. @param {unknown} value */
export function isUploadFingerprint(value) {
  return typeof value === 'string' && FINGERPRINT.test(value);
}

/**
 * Says whether two files are the same video without reading them whole: the size and a
 * SHA-256 of a megabyte at the start, the middle and the end, about 3 MB for any file. The
 * browser computes it before uploading, so a repeat is refused before any byte is sent;
 * the server computes it again from what it stored, and keeps its own.
 * @param {number} size
 * @param {(start: number, end: number) => Promise<Uint8Array>} read just the requested slice
 * @param {(bytes: Uint8Array) => Promise<string>} sha256 the hex digest
 */
export async function uploadFingerprint(size, read, sha256) {
  const ranges =
    size <= 3 * FINGERPRINT_SAMPLE
      ? [[0, size]]
      : [
          [0, FINGERPRINT_SAMPLE],
          [Math.floor(size / 2 - FINGERPRINT_SAMPLE / 2), Math.floor(size / 2 + FINGERPRINT_SAMPLE / 2)],
          [size - FINGERPRINT_SAMPLE, size],
        ];
  const parts = [];
  for (const [start, end] of ranges) {
    const bytes = await read(start, end);
    if (bytes.length !== end - start) throw new Error('Could not read the file to compare it.');
    parts.push(bytes);
  }
  const all = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return 'v1:' + size + ':' + (await sha256(all));
}
