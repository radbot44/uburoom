// Reusable, privacy-safe WebRTC connectivity diagnostics for direct and swarm peers.
// Reads RTCPeerConnection.getStats() through a strict allowlist so raw IP addresses,
// mDNS hostnames, SDP blobs, room secrets, and sensitive identifiers are never exposed.

const DIRECT_CANDIDATE_TYPES = new Set(['host', 'srflx', 'prflx']);
const KNOWN_CANDIDATE_TYPES = new Set(['host', 'srflx', 'prflx', 'relay']);
const KNOWN_PROTOCOLS = new Set(['udp', 'tcp']);
const KNOWN_NETWORK_TYPES = new Set(['bluetooth', 'cellular', 'ethernet', 'wifi', 'wimax', 'vpn', 'unknown']);

function classifyAddress(address) {
  if (typeof address !== 'string' || !address) return { ipFamily: 'unknown', isMdns: false };
  const lower = address.trim().toLowerCase();
  if (lower.endsWith('.local')) return { ipFamily: 'mdns', isMdns: true };
  if (lower.includes(':')) return { ipFamily: 'ipv6', isMdns: false };
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) return { ipFamily: 'ipv4', isMdns: false };
  return { ipFamily: 'unknown', isMdns: false };
}

function normalizeCandidateType(raw) {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (KNOWN_CANDIDATE_TYPES.has(s)) return s;
  return s ? 'unknown' : null;
}

function normalizeProtocol(raw) {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  return KNOWN_PROTOCOLS.has(s) ? s : null;
}

function normalizeNetworkType(raw) {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  return KNOWN_NETWORK_TYPES.has(s) ? s : null;
}

function finiteOrNull(value, digits = null) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  if (digits === null) return n;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function emptyCandidateCounts() {
  return { host: 0, srflx: 0, prflx: 0, relay: 0, other: 0 };
}

/**
 * Inspect an RTCPeerConnection via getStats() and return a sanitized,
 * privacy-preserving diagnostics snapshot suitable for multi-peer swarms.
 *
 * Never includes raw IP addresses, ports, mDNS hostnames, SDP, or credentials.
 *
 * @param {RTCPeerConnection | null | undefined} pc
 * @param {{
 *   peerLabel?: string,
 *   role?: string,
 *   iceMode?: 'host-only' | 'stun',
 *   status?: string,
 *   channelState?: string,
 *   iceGatherMs?: number | null,
 *   connectMs?: number | null,
 *   openedAt?: number | null,
 *   uploadBps?: number,
 *   downloadBps?: number,
 *   appBytesSent?: number,
 *   appBytesReceived?: number,
 *   retryAttempts?: number,
 *   failure?: { stage?: string, code?: string, reason?: string, retryable?: boolean, at?: number } | null,
 *   now?: () => number,
 * }} [meta]
 */
export async function collectDirectPeerDiagnostics(pc, meta = {}) {
  const now = typeof meta.now === 'function' ? meta.now : () => performance.now();
  const localCounts = emptyCandidateCounts();
  const remoteCounts = emptyCandidateCounts();

  let selectedPair = null;
  let localCandidate = null;
  let remoteCandidate = null;
  let dataChannelStat = null;
  let transportStat = null;
  let statsAvailable = false;

  if (pc && typeof pc.getStats === 'function') {
    try {
      const report = await pc.getStats();
      if (report && typeof report.forEach === 'function') {
        statsAvailable = true;
        const byId = new Map();
        const pairs = [];
        report.forEach((stat, key) => {
          if (!stat || typeof stat !== 'object') return;
          const id = stat.id || key;
          if (id) byId.set(id, stat);
          if (stat.type === 'local-candidate') {
            const ct = normalizeCandidateType(stat.candidateType);
            if (ct && ct in localCounts) localCounts[ct]++;
            else localCounts.other++;
          } else if (stat.type === 'remote-candidate') {
            const ct = normalizeCandidateType(stat.candidateType);
            if (ct && ct in remoteCounts) remoteCounts[ct]++;
            else remoteCounts.other++;
          } else if (stat.type === 'candidate-pair') {
            pairs.push(stat);
          } else if (stat.type === 'transport') {
            if (!transportStat || stat.selectedCandidatePairId) transportStat = stat;
          } else if (stat.type === 'data-channel') {
            if (!dataChannelStat || stat.label === 'uburoom-file') dataChannelStat = stat;
          }
        });

        if (transportStat?.selectedCandidatePairId) {
          selectedPair = byId.get(transportStat.selectedCandidatePairId) || null;
        }
        if (!selectedPair) {
          selectedPair =
            pairs.find(p => p.selected === true) ||
            pairs.find(p => p.nominated === true && p.state === 'succeeded') ||
            pairs.find(p => p.state === 'succeeded') ||
            null;
        }
        if (selectedPair) {
          localCandidate = byId.get(selectedPair.localCandidateId) || null;
          remoteCandidate = byId.get(selectedPair.remoteCandidateId) || null;
        }
      }
    } catch {
      // Closed or unsupported getStats implementation; fall back to metadata snapshot.
    }
  }

  const localType = normalizeCandidateType(localCandidate?.candidateType);
  const remoteType = normalizeCandidateType(remoteCandidate?.candidateType);
  const localProtocol = normalizeProtocol(localCandidate?.protocol);
  const remoteProtocol = normalizeProtocol(remoteCandidate?.protocol);
  const localAddr = classifyAddress(localCandidate?.address || localCandidate?.ip || '');
  const remoteAddr = classifyAddress(remoteCandidate?.address || remoteCandidate?.ip || '');

  let isDirect = null;
  if (localType === 'relay' || remoteType === 'relay') {
    isDirect = false;
  } else if (
    localType &&
    remoteType &&
    DIRECT_CANDIDATE_TYPES.has(localType) &&
    DIRECT_CANDIDATE_TYPES.has(remoteType)
  ) {
    isDirect = true;
  } else if (localType && DIRECT_CANDIDATE_TYPES.has(localType) && !remoteType) {
    isDirect = true;
  }

  const rttSec = selectedPair?.currentRoundTripTime;
  const rttMs = Number.isFinite(rttSec) && rttSec >= 0 ? finiteOrNull(rttSec * 1000, 1) : null;

  // Browser SCTP stats vary across engines; surface only real counters when present.
  const packetsDiscardedOnSend = finiteOrNull(selectedPair?.packetsDiscardedOnSend);
  const requestsSent = finiteOrNull(selectedPair?.requestsSent);
  const responsesReceived = finiteOrNull(selectedPair?.responsesReceived);
  const retransmittedBytes = finiteOrNull(transportStat?.retransmittedBytesSent);
  const retransmittedPackets = finiteOrNull(transportStat?.retransmittedPacketsSent);

  const openedAt = Number.isFinite(meta.openedAt) ? meta.openedAt : null;
  const uptimeMs = openedAt !== null && meta.status === 'connected' ? Math.max(0, Math.round(now() - openedAt)) : 0;

  const failure = meta.failure
    ? {
        stage: String(meta.failure.stage || 'unknown'),
        code: String(meta.failure.code || 'unknown'),
        reason: String(meta.failure.reason || ''),
        retryable: Boolean(meta.failure.retryable),
        at: Number.isFinite(meta.failure.at) ? meta.failure.at : null,
      }
    : null;

  return {
    peerLabel: String(meta.peerLabel || 'peer'),
    role: String(meta.role || 'peer'),
    iceMode: meta.iceMode === 'stun' ? 'stun' : 'host-only',
    status: String(meta.status || (pc?.connectionState === 'connected' ? 'connected' : 'closed')),
    iceGatheringState: String(pc?.iceGatheringState || 'unknown'),
    iceConnectionState: String(pc?.iceConnectionState || 'unknown'),
    connectionState: String(pc?.connectionState || 'unknown'),
    channelState: String(meta.channelState || dataChannelStat?.state || 'unknown'),
    statsAvailable,
    selectedCandidate: selectedPair
      ? {
          localType,
          remoteType,
          localProtocol,
          remoteProtocol,
          localNetworkType: normalizeNetworkType(localCandidate?.networkType),
          localIpFamily: localAddr.ipFamily,
          remoteIpFamily: remoteAddr.ipFamily,
          localIsMdns: localAddr.isMdns,
          remoteIsMdns: remoteAddr.isMdns,
        }
      : null,
    isDirect,
    transportProtocol: localProtocol || remoteProtocol || null,
    candidates: {
      local: localCounts,
      remote: remoteCounts,
    },
    timings: {
      iceGatherMs: finiteOrNull(meta.iceGatherMs, 0),
      connectMs: finiteOrNull(meta.connectMs, 0),
      uptimeMs,
    },
    rttMs,
    throughput: {
      uploadBps: Math.max(0, Math.round(Number(meta.uploadBps) || 0)),
      downloadBps: Math.max(0, Math.round(Number(meta.downloadBps) || 0)),
    },
    bytes: {
      appSent: Math.max(0, Math.round(Number(meta.appBytesSent) || 0)),
      appReceived: Math.max(0, Math.round(Number(meta.appBytesReceived) || 0)),
      channelSent: finiteOrNull(dataChannelStat?.bytesSent, 0),
      channelReceived: finiteOrNull(dataChannelStat?.bytesReceived, 0),
      transportSent: finiteOrNull(selectedPair?.bytesSent ?? transportStat?.bytesSent, 0),
      transportReceived: finiteOrNull(selectedPair?.bytesReceived ?? transportStat?.bytesReceived, 0),
      messagesSent: finiteOrNull(dataChannelStat?.messagesSent, 0),
      messagesReceived: finiteOrNull(dataChannelStat?.messagesReceived, 0),
    },
    reliability: {
      packetsDiscardedOnSend,
      retransmittedPackets,
      retransmittedBytes,
      stunRequestsSent: requestsSent,
      stunResponsesReceived: responsesReceived,
      retryAttempts: Math.max(0, Math.floor(Number(meta.retryAttempts) || 0)),
    },
    failure,
  };
}

/**
 * Aggregate multi-peer diagnostics snapshots into a single sanitized swarm/room report.
 * @param {{
 *   iceMode?: 'host-only' | 'stun',
 *   stunConfigured?: boolean,
 *   peers?: Array<Awaited<ReturnType<typeof collectDirectPeerDiagnostics>>>,
 *   cache?: { ramBytes?: number, maxMemoryBytes?: number, diskBytes?: number, maxDiskBytes?: number, diskEnabled?: boolean, fileCount?: number } | null,
 * }} input
 */
export function buildDirectDiagnosticsReport({
  iceMode = 'host-only',
  stunConfigured = false,
  peers = [],
  cache = null,
} = {}) {
  const list = Array.isArray(peers) ? peers : [];
  let connectedCount = 0;
  let directCount = 0;
  let failedCount = 0;
  let totalUploadBps = 0;
  let totalDownloadBps = 0;
  let totalAppSent = 0;
  let totalAppReceived = 0;

  for (const p of list) {
    if (!p) continue;
    if (p.status === 'connected') connectedCount++;
    if (p.isDirect === true) directCount++;
    if (p.status === 'failed') failedCount++;
    totalUploadBps += p.throughput?.uploadBps || 0;
    totalDownloadBps += p.throughput?.downloadBps || 0;
    totalAppSent += p.bytes?.appSent || 0;
    totalAppReceived += p.bytes?.appReceived || 0;
  }

  return {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    iceMode: iceMode === 'stun' ? 'stun' : 'host-only',
    stunConfigured: Boolean(stunConfigured),
    relayAllowed: false,
    summary: {
      peerCount: list.length,
      connectedCount,
      directCount,
      failedCount,
      uploadBps: totalUploadBps,
      downloadBps: totalDownloadBps,
      bytesSent: totalAppSent,
      bytesReceived: totalAppReceived,
    },
    cache: cache
      ? {
          ramBytes: Math.max(0, Math.round(Number(cache.ramBytes) || 0)),
          maxMemoryBytes: Math.max(0, Math.round(Number(cache.maxMemoryBytes) || 0)),
          diskBytes: Math.max(0, Math.round(Number(cache.diskBytes) || 0)),
          maxDiskBytes: Math.max(0, Math.round(Number(cache.maxDiskBytes) || 0)),
          diskEnabled: Boolean(cache.diskEnabled),
          fileCount: Math.max(0, Math.floor(Number(cache.fileCount) || 0)),
        }
      : null,
    peers: list,
  };
}
