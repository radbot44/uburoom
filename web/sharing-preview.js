/* Read-only projection of the choices already used by setup and Server settings. */
export function mountSharingPreview(host, edit) {
  const doc = host.ownerDocument;
  const add = (parent, tag, text) => {
    const node = doc.createElement(tag);
    node.textContent = text || '';
    parent.append(node);
    return node;
  };
  host.classList.add('sharing-preview');
  add(host, host.tagName === 'DETAILS' ? 'summary' : 'h3', 'Who can watch what');
  add(
    host,
    'p',
    'Members can watch every library listed here, even ones their media server does not share with them.',
  ).className = 'hint';
  const timing = add(host, 'p');
  timing.className = 'hint';
  const columns = add(host, 'div');
  columns.className = 'sharing-preview-columns';
  const rules = add(columns, 'div');
  add(rules, 'strong', 'Who can join');
  const ruleList = add(rules, 'ul');
  const catalog = add(columns, 'div');
  add(catalog, 'strong', 'Shared libraries');
  const libraryList = add(catalog, 'ul');
  const button = add(host, 'button', 'Edit libraries');
  button.type = 'button';
  button.className = 'quiet';
  button.addEventListener('click', edit);
  let lastRules, lastLibraries;

  return ({ sources, details, access, timing: note, discordServers }) => {
    const entries = access
      ? [
          ...(access.sourceMembers || []).map(id => {
            const source = sources?.find(item => item.id === id);
            return 'Members of ' + (source?.name || id);
          }),
          ...(access.accounts ? ['People with a local account'] : []),
          ...(access.password ? ['Anyone with the server password'] : []),
          ...(access.discord
            ? [
                'Discord server members' +
                  (discordServers ? ' · ' + (discordServers.join(', ') || 'No servers selected') : ''),
              ]
            : []),
          ...(access.guests ? ['Room guests (invited room only)'] : []),
        ]
      : ['Reading entry rules…'];
    const libraries = sources?.map(source => {
      if (source.type === 'uploads') return [source.name || 'Uploads', ''];
      const known = details.get(source.id);
      const all = source.selectLibraries && source.offered === null;
      const names =
        source.folders?.map(library => library.name) ??
        known?.libraries?.filter(library => library.offered).map(library => library.name);
      const scope = all ? 'All current and future libraries. ' : '';
      const unavailable = !known ? 'Reading library names…' : 'Library names unavailable.';
      const list = names ? names.join(', ') || 'No libraries' : unavailable;
      return [source.name || source.id, source.type === 'youtube' ? 'YouTube' : scope + list];
    }) ?? [['Reading shared sources…', '']];
    const set = (node, text) => {
      if (node.textContent !== text) node.textContent = text;
    };
    const rulesKey = JSON.stringify(entries);
    if (lastRules !== rulesKey) {
      lastRules = rulesKey;
      ruleList.replaceChildren();
      for (const entry of entries.length ? entries : ['No entry rules selected']) add(ruleList, 'li', entry);
    }
    const librariesKey = JSON.stringify(libraries);
    if (lastLibraries !== librariesKey) {
      lastLibraries = librariesKey;
      libraryList.replaceChildren();
      for (const [name, list] of libraries.length ? libraries : [['No media sources', '']]) {
        const row = add(libraryList, 'li');
        add(row, 'span', name);
        if (list && list !== name) add(row, 'div', list).className = 'hint';
      }
    }
    set(timing, note || '');
    timing.hidden = !note;
  };
}
