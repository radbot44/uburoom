import { formatBytes, formatSpeed, mountDirect, UPLOAD_LIMIT_PRESETS } from '../../shared/direct-room.mjs';
import { probeLocalFile } from '../ubuplayer.js';

export function mountPeerFiles(store, deps) {
  const $ = id => document.getElementById(id);
  const copies = new Map();
  let personalCopy;
  let state,
    pending,
    renderTimer,
    failure = '';
  const current = () => store.room.state;
  const local = () => store.stream.localFile;
  const support = !!(globalThis.VideoDecoder && globalThis.crypto?.subtle && globalThis.RTCPeerConnection);
  const client = {
    getState: () => state,
    requestCommand(action, args = {}) {
      const now = deps.time.serverNow();
      if (!state || state.roomId !== store.room.selected || !Number.isFinite(now))
        return Promise.reject(new Error('Waiting for room connection.'));
      return deps.call('room.direct', {
        roomId: state.roomId,
        args: {
          ...args,
          ...(action === 'file.share'
            ? { extension: copies.get(args.fileId)?.file.name.split('.').pop().toLowerCase() }
            : {}),
          action,
          viewerId: store.identity.viewerId,
          peerId: state.you.peerId,
          epoch: current().epoch,
          expiresAt: now + 5000,
        },
      });
    },
  };
  const direct = mountDirect({
    client: () => client,
    supported: support,
    player: {
      getLocalFile: () => (local()?.reader ? local() : local()?.file),
      unlockAudio: () => deps.ensureAudioProcessingInput?.(),
    },
    getRoomId: () => state?.roomId,
    getLocalCopy: id => copies.get(id),
    onPlayDirect: reader => void play({ reader }),
    onLostDirect: message => {
      pending = null;
      if (local()?.reader) {
        store.stream.localFile = undefined;
        if (current()?.peerRoom?.media) deps.applyState({ ...current(), mediaUrl: undefined }, true);
      }
      failure = message || '';
      schedule();
    },
    status: message => deps.fail(message),
    onUpdate: schedule,
  });

  function schedule() {
    if (!renderTimer) renderTimer = setTimeout(render, 150);
  }

  async function play(source) {
    const view = current();
    if (!view?.peerRoom?.media || view.format !== 'local' || local() || pending) return;
    const token = (pending = {});
    try {
      const probed = source.probed || (await probeLocalFile(source.file, { reader: source.reader }));
      if (token !== pending || current()?.mediaVersion !== view.mediaVersion || local()) return;
      if (!probed.webCodecsSupported) throw new Error('This browser cannot play the file. Try a server upload.');
      store.stream.localFile = {
        ...source,
        probed,
        mediaVersion: view.mediaVersion,
        name: source.file?.name || view.title,
        key: 'local-file:' + crypto.randomUUID(),
        origin: 'peer',
        audioId: probed.audioTracks?.find(a => a.default)?.id || probed.audioTracks?.[0]?.id,
      };
      failure = '';
      deps.applyState({ ...current() }, true);
    } catch (err) {
      if (pending === token) {
        const status = source.reader && direct.getFileTransferInfo(view.peerRoom.media.fileId)?.status;
        const sourceWait =
          ['missing-pieces', 'sender-unavailable', 'closed'].includes(err?.code) ||
          ['waiting-missing', 'waiting-source', 'sender-unavailable', 'reconnecting'].includes(status);
        failure = sourceWait ? '' : err.message;
      }
    } finally {
      if (pending === token) pending = null;
      schedule();
    }
  }

  async function add(roomId, files, ownCopies = false) {
    for (const file of files) {
      const probed = await probeLocalFile(file);
      if (!probed.webCodecsSupported || !(probed.duration > 0))
        throw new Error('Try uploading this video to the server instead.');
      const signer = ownCopies ? null : await direct.prepareOriginSigner();
      if ((!ownCopies && !signer) || state?.roomId !== roomId) throw new Error('Room changed. Choose the file again.');
      const { fileId, shareId } = await client.requestCommand('file.add', {
        ownCopies,
        extension: file.name.split('.').pop().toLowerCase(),
        title: file.name.replace(/\.[^.]+$/, ''),
        size: file.size,
        duration: probed.duration,
        originKey: signer?.originKey,
      });
      if (state?.roomId !== roomId) return;
      const copy = { file, probed };
      copies.set(fileId, copy);
      if (!ownCopies) await direct.registerConsentedFile(fileId, file, { shareId, signer });
      if (state?.media?.fileId === fileId) void play(copy);
    }
  }

  function update(view) {
    const next = view.peerRoom;
    if (state && state.roomId !== next?.roomId) leave();
    if (!next) return;
    const changed = next.mediaVersion !== state?.mediaVersion;
    if (changed) {
      direct.onMediaReset();
      pending = null;
      failure = '';
    }
    // A server handoff keeps the entry ID even though its media ID changes.
    const currentId = view.queueSummary?.current?.id;
    if (currentId !== personalCopy?.id) personalCopy = undefined;
    if (currentId && !next.media && state?.media?.id === currentId)
      personalCopy = { id: currentId, file: copies.get(state.media.fileId)?.file };
    state = next;
    direct.update(state);
    direct.syncQueue(state, state.upcoming, state.history);
    const id = state.media?.fileId;
    const keep = new Set([id, ...state.upcoming.map(x => x.fileId), ...state.history.map(x => x.fileId)]);
    for (const key of copies.keys()) if (!keep.has(key)) copies.delete(key);
    if (id && view.format === 'local' && !local() && !pending && !failure) {
      if (copies.has(id))
        queueMicrotask(() => {
          if (id === state?.media?.fileId && copies.has(id)) void play(copies.get(id));
        });
      else if (changed || direct.hasReceiveConsent()) direct.resume();
    }
    schedule();
  }

  function leave() {
    state = pending = null;
    failure = '';
    if (local()?.origin === 'peer') store.stream.localFile = undefined;
    copies.clear();
    personalCopy = undefined;
    direct.stop('', false, { clearCache: true });
    $('peer-controls').hidden = $('peer-watch').hidden = $('peer-copy').hidden = true;
    $('peer-dialog').close();
  }

  function render() {
    renderTimer = null;
    if (!state || state.roomId !== store.room.selected) return;
    const id = state.media?.fileId;
    const info = id && direct.getFileTransferInfo(id);
    const hasFiles = !!(id || state.upcoming.length || state.directShares.length);
    $('peer-controls').hidden = !hasFiles || !support;

    const hasSource = Boolean(info?.originOnline || info?.connectedSourceCount > 0);
    const waiting =
      ['waiting-missing', 'waiting-source', 'sender-unavailable'].includes(info?.status) ||
      (info?.role === 'receiver' && !info.complete && !hasSource);
    const canRetry =
      info?.role === 'receiver' &&
      hasSource &&
      (info.status === 'failed' || (Boolean(failure) && !waiting && info.status !== 'reconnecting'));
    $('peer-stop').hidden = info?.role !== 'sender';
    $('peer-copy').hidden = !support || !id || !!local() || !!pending;
    const choose = id && !local() && !pending && info && info.role !== 'sender';
    $('peer-watch').hidden = !support || !choose || (info.role === 'receiver' && !canRetry);
    $('peer-watch').textContent = info?.role === 'receiver' ? 'Retry' : 'Watch directly';
    if (id && !local()) {
      $('empty-hint').textContent = !support
        ? 'Direct playback requires WebCodecs and a secure connection.'
        : !info
          ? failure || 'Choose your copy of the same cut.'
          : info.role === 'offered'
            ? failure || 'Receive from this room. Viewers may see your IP address.'
            : receiverHint(info, waiting);
    }
    if (id) setStatus(document.querySelector('.queue-now-playing'), id);
    else document.querySelector('.queue-now-playing .peer-status')?.remove();
    for (const item of state.upcoming) {
      setStatus(document.querySelector('.queue-entry[data-entry-id="' + CSS.escape(item.id) + '"]'), item.fileId);
    }
  }

  function receiverHint(info, waiting) {
    const sender = info.senderName || 'sender';
    if (waiting) {
      const cached = info.cachedBytes > 0 ? ` (${formatBytes(info.cachedBytes)} cached)` : '';
      if (info.status === 'waiting-missing' || (info.cachedBytes > 0 && !info.originOnline))
        return 'Waiting for missing pieces…' + cached;
      return (info.originOnline ? `Waiting for ${sender}…` : 'Waiting for a source…') + cached;
    }
    if (info.status === 'failed') return info.error || failure || `Couldn’t connect to ${sender}.`;
    if (failure && info.status !== 'reconnecting') return failure;
    if (info.status === 'reconnecting')
      return info.retryAttempt > 0 && info.maxRetries > 0
        ? `Reconnecting to ${sender} (${info.retryAttempt}/${info.maxRetries})…`
        : `Reconnecting to ${sender}…`;
    const sources = info.activeSourceCount || info.connectedSourceCount || 0;
    const from = sources >= 2 ? `${sources} viewers` : !info.originOnline && sources === 1 ? '1 viewer' : sender;
    if (info.cachedBytes > 0) {
      const speed = formatSpeed(info.downloadBps);
      return `Loading from ${from}… ↓ ${Math.floor(info.percent || 0)}%${speed ? ' · ' + speed : ''}`;
    }
    return `Connecting to ${from}…`;
  }

  function setStatus(row, id) {
    const actions = row?.querySelector('.queue-entry-actions');
    if (!actions) return;
    const info = direct.getFileTransferInfo(id);
    let badge = actions.querySelector('.peer-status');
    if (!badge) {
      badge = document.createElement('button');
      badge.type = 'button';
      badge.className = 'peer-status';
      actions.prepend(badge);
    }
    const noSource =
      info?.role === 'receiver' && !info.complete && !info.originOnline && !(info.connectedSourceCount > 0);
    const label =
      info?.role === 'sender'
        ? '↑ Sharing'
        : copies.has(id)
          ? 'Local copy'
          : info?.complete
            ? '✓ Ready'
            : info?.status === 'waiting-missing' || (noSource && info?.cachedBytes > 0)
              ? 'Waiting for pieces'
              : ['waiting-source', 'sender-unavailable'].includes(info?.status) || noSource
                ? 'Waiting for source'
                : info?.status === 'failed'
                  ? 'Retry'
                  : info?.status === 'reconnecting'
                    ? 'Reconnecting…'
                    : info?.cachedBytes
                      ? '↓ ' + Math.floor(info.percent) + '%'
                      : info
                        ? 'Shared file'
                        : id === state.media?.fileId
                          ? 'Choose my copy'
                          : 'Own copies';
    const text = label + '  ···';
    if (badge.textContent !== text) badge.textContent = text;
    badge.title = 'File options';
    badge.onclick = () => {
      if (!info && !copies.has(id) && state.media?.fileId === id) $('local-file-choose').click();
      else settings(id);
    };
  }

  function settings(id) {
    const dialog = $('peer-dialog');
    $('peer-heading').textContent = id ? 'File options' : 'Upload settings';
    $('peer-preferences').hidden = !!id;
    $('peer-receive').checked = direct.hasReceiveConsent();
    $('peer-help').checked = direct.getContributeConsent();
    $('peer-help').disabled = !direct.hasReceiveConsent();
    $('peer-limit').value = String(direct.getUploadLimitBps());
    $('peer-preload').checked = direct.getPreloadEnabled();
    dialog.querySelectorAll('.peer-action').forEach(el => el.remove());
    const info = id && direct.getFileTransferInfo(id);
    function action(label, fn) {
      const button = document.createElement('button');
      button.className = 'quiet peer-action';
      button.type = 'button';
      button.textContent = label;
      button.onclick = () => {
        dialog.close();
        fn();
      };
      dialog.querySelector('form').lastElementChild.before(button);
    }
    const copy = copies.get(id)?.file;
    const active = id && id === state.media?.fileId;
    const extension = state.directShares.find(s => s.fileId === id)?.extension;
    const file =
      copy ||
      (active && extension && local()?.reader?.complete
        ? cachedFile(local().reader, current().title, extension)
        : null);
    const item = active ? state.media : state.upcoming.find(x => x.fileId === id);
    if (id && !active && item && !copy)
      action('Choose my copy', () => {
        const picker = document.createElement('input');
        picker.type = 'file';
        picker.accept = 'video/*,.mkv';
        picker.onchange = async () => {
          const file = picker.files[0];
          if (!file) return;
          try {
            const probed = await probeLocalFile(file);
            if (!state?.upcoming.some(x => x.id === item.id)) return;
            if (!probed.webCodecsSupported || Math.abs(probed.duration - item.duration) > 5)
              throw new Error('Choose a playable copy of the same cut.');
            copies.set(id, { file, probed });
            direct.beforeCopy(id, file);
            schedule();
          } catch (error) {
            deps.fail(error.message);
          }
        };
        picker.click();
      });
    if (active && !copy) action('Choose my copy', () => $('local-file-choose').click());
    if (info?.role === 'sender') action('Stop sharing', () => direct.stopSharingFile(id));
    else if (copies.has(id) && state.you.canChooseMedia && !state.directShares.some(s => s.fileId === id && s.source))
      action('Share directly', () => direct.shareFile(id, copy));
    else if (info?.role === 'receiver') {
      if (info.status === 'failed' && (info.originOnline || info.connectedSourceCount > 0))
        action('Retry', () => direct.retryFile(id));
      action(info.complete ? 'Clear cached copy' : 'Disconnect', () => direct.disconnectFile(id));
    } else if (info?.role === 'offered') action('Receive file', () => direct.watchFromSender(id));
    if (id && file && item && current().canUploadRoomFiles && current().capabilities?.chooseMedia) {
      const target = { roomId: state.roomId, entryId: item.id, fileId: id };
      action('Upload to server', () => deps.roomUploadsUI.uploadPeer(file, target));
    }
    if (id && file && current().canUploadLibraryFiles)
      action('Save to library', () =>
        deps.roomUploadsUI.savePeer(file, $('peer-settings')).catch(err => deps.fail(err.message)),
      );
    if (id) action('Upload settings', () => settings());
    dialog.showModal();
  }
  for (const { label, bps } of UPLOAD_LIMIT_PRESETS) $('peer-limit').add(new Option(label, String(bps)));
  $('peer-receive').onchange = e => {
    direct.setReceiveConsent(e.target.checked);
    $('peer-help').disabled = !e.target.checked;
    $('peer-help').checked = direct.getContributeConsent();
  };
  $('peer-help').onchange = e => direct.setContributeConsent(e.target.checked);
  $('peer-limit').onchange = e => direct.setUploadLimitBps(Number(e.target.value));
  $('peer-preload').onchange = e => direct.setPreloadEnabled(e.target.checked);
  $('peer-settings').onclick = () => settings();
  $('peer-stop').onclick = () => direct.stopSharingFile(state.media.fileId);
  $('peer-watch').onclick = () => {
    failure = '';
    const id = state.media.fileId;
    if (direct.getFileTransferInfo(id)?.role === 'receiver') {
      direct.retryFile(id);
      direct.resume();
    } else direct.watchFromSender(id);
  };
  $('peer-copy').onclick = () => $('local-file-choose').click();

  // Read verified pieces on demand, without assembling another movie-sized Blob.
  function cachedFile(reader, title, extension) {
    return {
      name: title.replace(/[\\/:*?"<>|]/g, '_') + '.' + extension,
      size: reader.size,
      readChunk: async (start, end) => new Blob([await reader.read(start, end)]),
      slice(start, end) {
        return { arrayBuffer: async () => (await this.readChunk(start, end)).arrayBuffer() };
      },
    };
  }

  return {
    capable: support,
    localForEntry: id => (id && personalCopy?.id === id ? personalCopy.file : undefined),
    async uploaded(entry, item) {
      if (entry.roomId !== state?.roomId) return;
      try {
        await client.requestCommand('file.uploaded', { ...entry, mediaId: item.id });
      } catch (err) {
        deps.fail('Uploaded, but the queue did not switch. ' + err.message);
      }
    },
    add,
    update,
    leave,
    useCopy(id, { file, probed }) {
      pending = null;
      failure = '';
      copies.set(id, { file, probed });
      direct.beforeCopy(id, file);
      schedule();
    },
    receive: direct.receive,
    lost: direct.onConnectionLost,
    heartbeat() {
      if (!state) return;
      direct.heartbeat();
      if (current()?.mediaUrl)
        direct.setBufferedAhead(deps.activePlayer.bufferedAhead(deps.activePlayer.currentTime()));
      if (state.media || state.upcoming.length) schedule();
    },
  };
}
