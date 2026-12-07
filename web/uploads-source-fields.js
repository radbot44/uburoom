/* File intake and library policy fields shared by setup and Server settings. */

const tiers = [
  ['members', 'Members'],
  ['trusted', 'Trusted'],
  ['admins', 'Admins'],
  ['operator', 'Operator'],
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
  const field = label => {
    const wrapper = node('label', host, '', fieldClass);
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
    const wrapper = node('label', host, '', 'form-checkbox');
    const control = Object.assign(node('input', wrapper), { type: 'checkbox', checked });
    node('span', wrapper, label);
    return control;
  };
  const directory = input('Storage folder', 'text', settings.directory || '', {
    placeholder: 'uploads in the data folder',
  });
  const total = input('Storage limit (GiB)', 'number', settings.max_total_gb ?? 20, {
    min: '0',
    max: '10000',
    step: 'any',
    required: true,
  });
  const files = checkbox('Allow file uploads', settings.files?.enabled ?? true);
  const fileTier = select('Who can upload files', tiers, settings.files?.allow || 'trusted');
  const size = input('Max file size (MiB)', 'number', settings.files?.max_file_mb ?? 4096, {
    min: '1',
    max: '65536',
    required: true,
  });
  const library = checkbox('Offer saved videos', settings.library?.enabled ?? true);
  const room = checkbox('Allow room-only uploads', settings.room?.enabled ?? true);
  const expiry = input('Room upload expiry (hours)', 'number', settings.room?.expire_hours ?? 24, {
    min: '1',
    max: '720',
    required: true,
  });
  const saveTier = select('Who can save videos', tiers, settings.library?.allow || 'trusted');
  const deletion = select(
    'Who can delete saved videos',
    [
      ['uploader_or_admin', 'Uploader or admins'],
      ['admins_only', 'Admins only'],
    ],
    settings.library?.delete_policy || 'uploader_or_admin',
  );
  const webEnabled = checkbox('Allow public web video links', settings.web_links?.enabled ?? false);
  const webTier = select('Who can fetch web links', tiers, settings.web_links?.allow || 'trusted');
  const webSize = input('Max web item size (MiB)', 'number', settings.web_links?.max_item_mb ?? 1024, {
    min: '1',
    max: '65536',
    required: true,
  });
  const webDuration = input('Max web duration (minutes)', 'number', settings.web_links?.max_duration_minutes ?? 60, {
    min: '1',
    max: '1440',
    required: true,
  });
  const webAllowedUrls = textarea('Allowed URLs or domains', settings.web_links?.allowed_urls, {
    placeholder: 'Any public site when blank (e.g. vimeo.com, clips.twitch.tv)',
  });
  const webBlockedUrls = textarea('Blocked URLs or domains', settings.web_links?.blocked_urls, {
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
