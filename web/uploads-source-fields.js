/* File intake and library policy fields shared by setup and Server settings. */

const tiers = [
  ['members', 'Members'],
  ['admins', 'Admins'],
  ['operator', 'Owner'],
];

export function mountUploadsSourceFields(host, settings = {}, fieldClass = 'server-settings-field', inputClass = '') {
  const doc = host.ownerDocument;
  const node = (tag, parent, text, className) => {
    const element = doc.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    parent.append(element);
    return element;
  };
  // Fields go to the form itself, then to its Advanced options.
  let target = host;
  const field = label => {
    const wrapper = node('label', target, '', fieldClass);
    node('span', wrapper, label);
    return wrapper;
  };
  const input = (label, type, value, properties = {}) =>
    Object.assign(node('input', field(label), '', inputClass), { type, value: String(value), ...properties });
  const select = (label, options, value) => {
    const control = node('select', field(label), '', inputClass);
    for (const [key, text] of options) node('option', control, text).value = key;
    control.value = value;
    return control;
  };
  const textarea = (label, value, properties = {}) =>
    Object.assign(node('textarea', field(label), '', inputClass), {
      value: Array.isArray(value) ? value.join('\n') : String(value || ''),
      rows: 3,
      spellcheck: false,
      ...properties,
    });
  const parseUrlList = raw =>
    String(raw || '')
      .split(/[\r\n,]+/)
      .map(entry => entry.trim())
      .filter(Boolean);
  const checkbox = (label, checked) => {
    const wrapper = node('label', target, '', 'form-checkbox');
    const control = Object.assign(node('input', wrapper), { type: 'checkbox', checked });
    node('span', wrapper, label);
    return control;
  };
  const total = input('Storage limit (GB)', 'number', settings.max_total_gb ?? 20, {
    min: '0',
    max: '10000',
    step: 'any',
    required: true,
  });
  const fileTier = select('Who can upload files', tiers, settings.files?.allow || 'admins');
  const webEnabled = checkbox('Also allow links to videos on other websites', settings.web_links?.enabled ?? false);

  const setup = fieldClass === 'setup-field';
  const advanced = node('details', host, '', setup ? 'setup-manual' : 'server-source-advanced');
  node('summary', advanced, 'Advanced options');
  target = node('div', advanced, '', setup ? '' : 'server-source-advanced-body');
  // An invalid field cannot take focus while its section is closed.
  advanced.addEventListener('invalid', () => (advanced.open = true), true);
  const directory = input('Storage folder', 'text', settings.directory || '', {
    placeholder: 'uploads in the data folder',
  });
  const files = checkbox('Allow file uploads', settings.files?.enabled ?? true);
  const size = input('Largest file (MB)', 'number', settings.files?.max_file_mb ?? 4096, {
    min: '1',
    max: '65536',
    required: true,
  });
  const room = checkbox('Allow uploads for one room only', settings.room?.enabled ?? true);
  const expiry = input('Delete room uploads after (hours)', 'number', settings.room?.expire_hours ?? 24, {
    min: '1',
    max: '720',
    required: true,
  });
  const library = checkbox('Allow saving uploads to the library', settings.library?.enabled ?? true);
  const saveTier = select('Who can save videos', tiers, settings.library?.allow || 'admins');
  const deletion = select(
    'Who can delete saved videos',
    [
      ['uploader_or_admin', 'Uploader or admins'],
      ['admins_only', 'Admins only'],
    ],
    settings.library?.delete_policy || 'uploader_or_admin',
  );
  const webTier = select('Who can add website links', tiers, settings.web_links?.allow || 'admins');
  const webSize = input('Largest website video (MB)', 'number', settings.web_links?.max_item_mb ?? 1024, {
    min: '1',
    max: '65536',
    required: true,
  });
  const webDuration = input(
    'Longest website video (minutes)',
    'number',
    settings.web_links?.max_duration_minutes ?? 60,
    {
      min: '1',
      max: '1440',
      required: true,
    },
  );
  const webAllowedUrls = textarea('Allowed websites', settings.web_links?.allowed_urls, {
    placeholder: 'Any public site when blank (e.g. vimeo.com, clips.twitch.tv)',
  });
  const webBlockedUrls = textarea('Blocked websites', settings.web_links?.blocked_urls, {
    placeholder: 'None (e.g. tiktok.com, example.com/ads/)',
  });
  return () => ({
    directory: directory.value.trim(),
    max_total_gb: total.valueAsNumber,
    files: { enabled: files.checked, allow: fileTier.value, max_file_mb: size.valueAsNumber },
    room: { enabled: room.checked, expire_hours: expiry.valueAsNumber },
    library: { enabled: library.checked, allow: saveTier.value, delete_policy: deletion.value },
    web_links: {
      enabled: webEnabled.checked,
      allow: webTier.value,
      max_item_mb: webSize.valueAsNumber,
      max_duration_minutes: webDuration.valueAsNumber,
      allowed_urls: parseUrlList(webAllowedUrls.value),
      blocked_urls: parseUrlList(webBlockedUrls.value),
    },
  });
}
