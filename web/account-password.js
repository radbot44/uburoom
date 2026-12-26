/* The set-password page opened from a local account's one-time link (/account/password#<token>). */
const $ = id => document.getElementById(id);
const TOKEN_STORAGE_KEY = 'uburoom.passwordLinkToken';
// The token lives only in the fragment, which browsers never send; stash it in sessionStorage
// so accidental refreshes do not strand the user, then take it out of the address bar.
function readToken() {
  const fromHash = location.hash.slice(1);
  if (fromHash) {
    try {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, fromHash);
    } catch {}
    history.replaceState(null, '', location.pathname);
    return fromHash;
  }
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}
function clearStoredToken() {
  try {
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {}
}
let currentLink;

function wirePasswordToggle(toggleId, inputId) {
  const toggle = $(toggleId);
  const input = $(inputId);
  if (!toggle || !input) return;
  toggle.addEventListener('click', () => {
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(reveal));
    toggle.textContent = reveal ? 'Hide' : 'Show';
  });
}
wirePasswordToggle('password-new-toggle', 'password-new');
wirePasswordToggle('password-confirm-toggle', 'password-confirm');

async function post(path, data, signal) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || 'Request failed; try again');
  return value;
}

function renderAccountStatus(info) {
  const status = $('password-status');
  status.textContent = '';
  if (info.name && info.name !== info.username) {
    status.append(`For ${info.name} — Username: `);
  } else {
    status.append('Username: ');
  }
  const code = document.createElement('code');
  code.textContent = info.username;
  status.append(code);
}

async function start() {
  // Following a corrected link can change only the fragment. Treat the new
  // account as a fresh form even when the previous request is still pending.
  currentLink?.controller.abort();
  const link = { token: readToken(), controller: new AbortController() };
  currentLink = link;
  $('password-title').textContent = 'Set your password';
  $('password-form').hidden = true;
  $('password-username').value = '';
  $('password-error').textContent = '';
  $('password-submit').disabled = false;
  for (const id of ['password-new', 'password-confirm']) {
    $(id).value = '';
    $(id).type = 'password';
    $(id + '-toggle').setAttribute('aria-pressed', 'false');
    $(id + '-toggle').textContent = 'Show';
  }
  const { token, controller } = link;
  if (!token) {
    $('password-status').textContent = 'This link is incomplete. Open the whole link you were given.';
    return;
  }
  $('password-status').textContent = 'Checking link…';
  try {
    const info = await post('/api/local-accounts/link', { token }, controller.signal);
    if (currentLink !== link) return;
    $('password-title').textContent = info.purpose === 'reset' ? 'Choose a new password' : 'Set your password';
    renderAccountStatus(info);
    $('password-username').value = info.username;
    $('password-form').hidden = false;
    $('password-new').focus();
  } catch (error) {
    if (currentLink === link) $('password-status').textContent = error.message;
  }
}

$('password-form').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('password-form').hidden || $('password-submit').disabled) return;
  const link = currentLink;
  const password = $('password-new').value;
  $('password-error').textContent = '';
  if (password !== $('password-confirm').value) {
    $('password-error').textContent = 'The passwords don’t match.';
    $('password-confirm').focus();
    return;
  }
  $('password-submit').disabled = true;
  try {
    await post('/api/local-accounts/password', { token: link.token, password }, link.controller.signal);
    if (currentLink !== link) return;
    clearStoredToken();
    $('password-form').hidden = true;
    $('password-status').textContent = 'Password set. Opening uburoom…';
    location.assign('/');
  } catch (error) {
    if (currentLink !== link) return;
    $('password-error').textContent = error.message;
    $('password-submit').disabled = false;
  }
});

window.addEventListener('hashchange', () => {
  if (location.hash) void start();
});
void start();
