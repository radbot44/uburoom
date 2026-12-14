// Direct, ordered byte ranges for UbuPlayer. The embedding room owns consent,
// authenticated signaling and the lifetime of each pair. No discovery or relay.
const BLOCK = 1024 * 1024;
const FRAME = 16 * 1024;
const MAX_READS = 16;

export function validFileRange(start, end, size) {
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end > start &&
    end <= size &&
    end - start <= BLOCK
  );
}

// Only accept a single, data-only session with host candidates. Both ends
// gather completely before signaling; there is no later trickle channel.
export function validDirectSdp(sdp) {
  if (typeof sdp !== 'string' || sdp.length > 16384 || !sdp.startsWith('v=0')) return false;
  const sections = sdp.match(/^m=.*/gm) || [];
  const candidates = sdp.match(/^a=candidate:.*/gim) || [];
  return (
    sections.length === 1 &&
    /^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/i.test(sections[0]) &&
    candidates.length > 0 &&
    candidates.length <= 48 &&
    candidates.every(line => / typ host(?: |$)/i.test(line) && !/ typ (?:relay|srflx|prflx)/i.test(line))
  );
}

/**
 * A receiver calls offer(); the file owner answers via accept(sdp).
 * onReader receives a UbuPlayer range reader, never a URL or a file name.
 * Call close() on room/connection loss, revoked consent or a title change.
 * @param {{file?: File, signal: (sdp: string) => void, onReader?: (reader: object) => void,
 *   onFailure: (message: string) => void}} options
 */
export function directFilePeer({ file, signal, onReader, onFailure }) {
  const pc = new globalThis.RTCPeerConnection({ iceServers: [] });
  const channel = pc.createDataChannel('uburoom-file', { negotiated: true, id: 0, ordered: true });
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = 128 * 1024;
  const reads = [];
  let closed = false;
  let size = 0;
  let accepted = false;
  let timer = setTimeout(() => fail('Direct connection timed out. Try your own copy.'), 15000);
  let sending = false;
  let resume;
  let gathered;

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    gathered?.();
    resume?.();
    for (const read of reads.splice(0)) read.reject(new Error('Direct connection closed.'));
    channel.close();
    pc.close();
  }
  function fail(message = 'Direct connection lost. Try your own copy.') {
    if (closed) return;
    close();
    onFailure(message);
  }
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) fail();
  };
  channel.onclose = channel.onerror = () => fail();

  async function describe(description) {
    await pc.setLocalDescription(description);
    if (!closed && pc.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        gathered = resolve;
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') resolve();
        };
      });
    }
    if (closed) return;
    const sdp = pc.localDescription.sdp;
    if (!validDirectSdp(sdp)) return fail('No direct network path. Try your own copy.');
    signal(sdp);
  }

  // One outstanding range on the wire. The reliable, ordered stream needs no
  // per-packet IDs. A slow peer cannot queue arbitrary file reads or sends.
  async function serve(data) {
    if (sending || typeof data !== 'string' || data.length > 64) return fail();
    const [start, end] = JSON.parse(data);
    if (!validFileRange(start, end, file.size)) return fail();
    sending = true;
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    if (bytes.length !== end - start) return fail();
    for (let offset = 0; offset < bytes.length; offset += FRAME) {
      if (channel.bufferedAmount > 512 * 1024) {
        await new Promise(resolve => {
          resume = resolve;
        });
      }
      if (closed) return;
      channel.send(bytes.subarray(offset, offset + FRAME));
    }
    sending = false;
  }
  channel.onbufferedamountlow = () => resume?.();

  function request() {
    clearTimeout(timer);
    if (!reads.length || closed) return;
    const { start, end } = reads[0];
    timer = setTimeout(() => fail('File transfer stalled. Try your own copy.'), 30000);
    channel.send(JSON.stringify([start, end]));
  }
  async function read(start, end) {
    if (closed || reads.length >= MAX_READS || !validFileRange(start, end, size)) {
      throw new Error('Direct range unavailable.');
    }
    return new Promise((resolve, reject) => {
      reads.push({ start, end, bytes: new Uint8Array(end - start), offset: 0, resolve, reject });
      if (reads.length === 1) request();
    });
  }
  function receive(data) {
    if (!size) {
      if (typeof data !== 'string' || !/^[1-9]\d{0,15}$/.test(data) || !Number.isSafeInteger(Number(data)))
        return fail();
      size = Number(data);
      clearTimeout(timer);
      onReader({
        size,
        read,
        async probe() {
          return { fileSize: size, initialBytes: await read(0, Math.min(size, BLOCK)) };
        },
        // UbuPlayer may replace its decoder while the embedding room still owns this connection.
        abort() {},
      });
      return;
    }
    const next = reads[0];
    if (
      !next ||
      !(data instanceof ArrayBuffer) ||
      !data.byteLength ||
      data.byteLength > FRAME ||
      data.byteLength > next.bytes.length - next.offset
    )
      return fail();
    next.bytes.set(new Uint8Array(data), next.offset);
    next.offset += data.byteLength;
    if (next.offset === next.bytes.length) {
      reads.shift().resolve(next.bytes);
      request();
    }
  }
  channel.onopen = () => {
    if (!file || closed) return;
    clearTimeout(timer);
    channel.send(String(file.size));
  };
  channel.onmessage = event => {
    if (closed) return;
    if (file) void serve(event.data).catch(() => fail());
    else receive(event.data);
  };
  return {
    close,
    async offer() {
      try {
        await describe(await pc.createOffer());
      } catch {
        fail();
      }
    },
    async accept(sdp) {
      if (closed || accepted || !validDirectSdp(sdp)) return fail();
      accepted = true;
      try {
        await pc.setRemoteDescription({ type: file ? 'offer' : 'answer', sdp });
        if (file && !closed) await describe(await pc.createAnswer());
      } catch {
        fail();
      }
    },
  };
}
