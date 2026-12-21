// A video picker accepts file drops anywhere in its window, including the
// modal backdrop. The host still owns validation, staging and confirmation.
export function bindFileDrop(win, { enabled, showDrop, onFiles }) {
  let depth = 0;
  function reset() {
    depth = 0;
    showDrop(false);
  }
  function accept(event) {
    if (!event.dataTransfer?.types?.includes('Files') || !enabled()) return false;
    event.preventDefault();
    return true;
  }
  win.addEventListener('dragenter', event => {
    if (!accept(event)) return;
    depth++;
    showDrop(true);
  });
  win.addEventListener('dragover', event => {
    if (!accept(event)) return;
    event.dataTransfer.dropEffect = 'copy';
    showDrop(true);
  });
  win.addEventListener('dragleave', event => {
    if (depth > 0) depth--;
    if (!depth && !event.relatedTarget) reset();
  });
  win.addEventListener('drop', event => {
    reset();
    if (accept(event)) onFiles(event.dataTransfer.files);
  });
  return reset;
}
