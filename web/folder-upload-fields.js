/* Shared folder-library upload settings fields for Server settings and first-run Setup. */

export const UPLOAD_DEFAULTS = Object.freeze({
  enabled: true,
  allow: 'trusted',
  maxFileMb: 2048,
  maxFolderGb: 50,
  deletePolicy: 'uploader_or_admin',
});

/**
 * Serializes a draft library's upload state for `setup/step` (`choose`) or `update`.
 * @param {any} upload
 * @param {{hadUpload?: boolean, forCreate?: boolean}} [options]
 */
export function uploadPayload(upload, { hadUpload = false, forCreate = false } = {}) {
  if (upload?.enabled) {
    return {
      enabled: true,
      allow: upload.allow || UPLOAD_DEFAULTS.allow,
      maxFileMb: upload.maxFileMb ?? UPLOAD_DEFAULTS.maxFileMb,
      maxFolderGb: upload.maxFolderGb ?? UPLOAD_DEFAULTS.maxFolderGb,
      deletePolicy: upload.deletePolicy || UPLOAD_DEFAULTS.deletePolicy,
    };
  }
  if (!forCreate && hadUpload) return false;
  return undefined;
}

/**
 * Renders the "Allow uploads to this library" toggle and settings grid into `parent`.
 * Updates `state.upload` in place and re-renders only its own container when toggled.
 * @param {HTMLElement} parent
 * @param {{type: string, upload: any, paths?: string[]}} state
 * @param {{gridClass?: string, fieldClass?: string, onChange?: () => void}} [options]
 */
export function renderFolderUploadFields(
  parent,
  state,
  { gridClass = 'server-settings-grid', fieldClass = 'server-settings-field', onChange } = {},
) {
  const doc = parent.ownerDocument;
  const node = (tag, target, text, className) => {
    const el = doc.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    target?.append(el);
    return el;
  };
  const wrap = node('div', parent, null, 'server-source-upload');

  function paint() {
    wrap.replaceChildren();
    const isShows = state.type === 'shows';
    if (isShows && state.upload?.enabled) state.upload = null;

    const toggleRow = node('label', wrap, null, 'form-checkbox');
    const check = node('input', toggleRow);
    check.type = 'checkbox';
    check.checked = Boolean(!isShows && state.upload?.enabled);
    check.dataset.blocked = isShows ? 'true' : '';
    check.disabled = isShows;
    node('span', toggleRow, 'Allow uploads to this library');
    check.addEventListener('change', () => {
      if (check.checked) {
        state.upload = { ...UPLOAD_DEFAULTS, ...(state.upload || {}), enabled: true };
      } else {
        state.upload = null;
      }
      paint();
      onChange?.();
    });

    if (isShows) {
      node('p', wrap, 'Uploads are available for Movies libraries only.', 'hint');
      return;
    }
    if (!state.upload?.enabled) return;

    const grid = node('div', wrap, null, gridClass);

    const allowField = node('label', grid, null, fieldClass);
    node('span', allowField, 'Who can upload');
    const allowSelect = node('select', allowField);
    for (const [val, text] of [
      ['members', 'Members'],
      ['trusted', 'Trusted'],
      ['admins', 'Admins'],
      ['operator', 'Operator'],
    ]) {
      const opt = node('option', allowSelect, text);
      opt.value = val;
    }
    allowSelect.value = state.upload.allow || UPLOAD_DEFAULTS.allow;
    allowSelect.addEventListener('change', () => {
      state.upload.allow = allowSelect.value;
      onChange?.();
    });

    const deleteField = node('label', grid, null, fieldClass);
    node('span', deleteField, 'Who can delete uploads');
    const deleteSelect = node('select', deleteField);
    for (const [val, text] of [
      ['uploader_or_admin', 'Uploader or admins'],
      ['admins_only', 'Admins only'],
    ]) {
      const opt = node('option', deleteSelect, text);
      opt.value = val;
    }
    deleteSelect.value = state.upload.deletePolicy || UPLOAD_DEFAULTS.deletePolicy;
    deleteSelect.addEventListener('change', () => {
      state.upload.deletePolicy = deleteSelect.value;
      onChange?.();
    });

    const maxFileField = node('label', grid, null, fieldClass);
    node('span', maxFileField, 'Max file size (MB)');
    const maxFileInput = node('input', maxFileField);
    Object.assign(maxFileInput, {
      type: 'number',
      min: '1',
      max: '65536',
      step: '1',
      value: String(state.upload.maxFileMb ?? UPLOAD_DEFAULTS.maxFileMb),
    });
    maxFileInput.addEventListener('input', () => {
      state.upload.maxFileMb = maxFileInput.valueAsNumber;
      onChange?.();
    });

    const maxFolderField = node('label', grid, null, fieldClass);
    node('span', maxFolderField, 'Folder limit (GB)');
    const maxFolderInput = node('input', maxFolderField);
    Object.assign(maxFolderInput, {
      type: 'number',
      min: '0.1',
      max: '10000',
      step: 'any',
      value: String(state.upload.maxFolderGb ?? UPLOAD_DEFAULTS.maxFolderGb),
    });
    maxFolderInput.addEventListener('input', () => {
      state.upload.maxFolderGb = maxFolderInput.valueAsNumber;
      onChange?.();
    });

    if ((state.paths?.length || 0) > 1) {
      node('p', wrap, 'Uploads save to the first folder listed.', 'hint');
    }
  }

  paint();
  return { element: wrap, refresh: paint };
}
