'use strict';
const path = require('node:path');

const POLICIES = {
  '/privacy': 'privacy-policy.md',
  '/terms': 'terms-of-service.md',
};
const DOCS = path.join(__dirname, '../../docs');
const LICENSE_URL = 'https://github.com/radbot44/uburoom/blob/main/LICENSE';
const escape = text =>
  text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const isPolicyPage = route => Object.hasOwn(POLICIES, route);

// The bundled policies use a title, paragraphs, bullet lists and links only.
function renderPolicy(markdown) {
  const [heading, ...blocks] = markdown.trim().replace(/\r\n/g, '\n').split('\n\n');
  const title = escape(heading.slice(2));
  const body = blocks
    .map(block => {
      const text = escape(block).replace(
        /\[([^\]\n]+)\]\((https:\/\/[^)\s]+|\.\.\/LICENSE)\)/g,
        (_, label, url) => `<a href="${url === '../LICENSE' ? LICENSE_URL : url}">${label}</a>`,
      );
      if (text.startsWith('- '))
        return (
          '<ul>' +
          text
            .split('\n')
            .map(line => `<li>${line.slice(2)}</li>`)
            .join('') +
          '</ul>'
        );
      return `<p>${text}</p>`;
    })
    .join('\n');
  return { title, body };
}

async function policyPage(route, config, readAsset) {
  const { title, body } = renderPolicy(await readAsset(path.join(DOCS, POLICIES[route]), 'utf8'));
  const origin = escape(config.publicUrl || 'https://localhost');
  const name = escape(config.serverName || config.publicUrl || 'https://localhost');
  const contact = config.policyContact ? `<p>Operator contact: ${escape(config.policyContact)}</p>` : '';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title>
    <link rel="icon" href="/favicon.svg" type="image/svg+xml">
    <link rel="stylesheet" href="/policy.css">
  </head>
  <body>
    <main>
      <h1>${title}</h1>
      <aside>
        <p>Applies to <a href="${origin}">${name}</a>.</p>
        ${contact}
      </aside>
      ${body}
      <footer>${route === '/privacy' ? '<a href="/terms">Terms of Service</a>' : '<a href="/privacy">Privacy Policy</a>'}</footer>
    </main>
  </body>
</html>`;
}

module.exports = { isPolicyPage, policyPage };
