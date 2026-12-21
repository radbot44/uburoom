export function videoDropError(files, accept) {
  if (files.length !== 1) return 'Drop one video at a time.';
  const file = files[0];
  const matches = accept.split(',').some(ext => ext.startsWith('.') && file.name.toLowerCase().endsWith(ext));
  if (!file.type.startsWith('video/') && !matches) return 'Choose a video file, such as an MP4 or MKV.';
  if (!file.size) return 'That file is empty.';
  return '';
}

// A library target, the room document and the window's picker see the same
// bubbling drop. The first handler to claim it owns it, even if it opens a modal.
export function bindFileDrop(target, { enabled, showDrop, onFiles, preventNavigation = false }) {
  let depth = 0;
  let visible = false;
  function show(active) {
    if (active === visible) return;
    visible = active;
    showDrop(active);
  }
  function reset() {
    depth = 0;
    show(false);
  }
  function accept(event) {
    if (event.defaultPrevented || !event.dataTransfer?.types?.includes('Files')) return false;
    if (!enabled()) {
      reset();
      if (preventNavigation) {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'none';
      }
      return false;
    }
    event.preventDefault();
    return true;
  }
  target.addEventListener('dragenter', event => {
    if (!accept(event)) return;
    depth++;
    show(true);
  });
  target.addEventListener('dragover', event => {
    if (!accept(event)) return;
    event.dataTransfer.dropEffect = 'copy';
    show(true);
  });
  target.addEventListener('dragleave', event => {
    if (depth > 0) depth--;
    if (!depth && !event.relatedTarget) reset();
  });
  target.addEventListener('dragend', reset);
  target.addEventListener('drop', event => {
    reset();
    if (accept(event)) onFiles(event.dataTransfer.files);
  });
  return reset;
}
