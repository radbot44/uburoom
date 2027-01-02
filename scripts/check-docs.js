#!/usr/bin/env node
'use strict';

// Check the inline links, picture sources and heading fragments used in our Markdown.
// Use the same path resolution when preparing the offline guides.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function mapLinks(file, text, visit) {
  let fenced = false;
  return text.replace(/^[^\r\n]+/gm, line => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced) return line;
    return line.replace(/(\]\(|(?:src|srcset|href)=")([^\s)"]+)/g, (match, prefix, url) => {
      if (/^(?:[a-z]+:|\/\/)/i.test(url)) return match;
      const [name, fragment] = url.split('#');
      const target = name ? path.posix.join(path.posix.dirname(file), decodeURIComponent(name)) : file;
      return prefix + visit(url, target, fragment);
    });
  });
}

function anchors(text) {
  const ids = new Set();
  for (const [, name] of text.matchAll(/<a (?:name|id)="([^"]+)"/g)) ids.add(name);
  for (const [, title] of text.matchAll(/^#{1,6} +(.+)$/gm)) {
    const id = title
      .trim()
      .toLowerCase()
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[^\p{L}\p{N}_ -]/gu, '')
      .replaceAll(' ', '-');
    let unique = id;
    for (let i = 1; ids.has(unique); i++) unique = `${id}-${i}`;
    ids.add(unique);
  }
  return ids;
}

function checkDocs(root, pages) {
  const documents = new Map();
  const headings = new Map();
  for (const file of pages) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    documents.set(file, text);
    headings.set(file, anchors(text));
  }
  const errors = [];
  let count = 0;
  for (const [file, text] of documents) {
    mapLinks(file, text, (url, target, fragment) => {
      count++;
      if (
        target.startsWith('../') ||
        !fs.existsSync(path.join(root, target)) ||
        (target.endsWith('.md') && !documents.has(target)) ||
        (fragment && !headings.get(target)?.has(decodeURIComponent(fragment)))
      ) {
        errors.push(`${file} → ${url}`);
      }
      return url;
    });
  }
  if (errors.length) throw new Error('Unresolved documentation links:\n' + errors.join('\n'));
  return count;
}

function checkPortable(root) {
  const slot = fs.readFileSync(path.join(root, 'current.txt'), 'utf8').trim();
  if (!/^[\w-][\w.-]*$/.test(slot)) throw new Error('Invalid portable slot');
  for (const dir of [root, path.join(root, 'versions', slot, 'app')]) {
    const pages = fs
      .readdirSync(path.join(dir, 'docs'))
      .filter(file => file.endsWith('.md'))
      .map(file => 'docs/' + file);
    for (const file of [
      'LICENSE',
      'config.example.yaml',
      'docs/README.md',
      'docs/remote-access.md',
      'docs/terms-of-service.md',
      'docs/privacy-policy.md',
      'docs/third-party.md',
    ]) {
      if (!fs.existsSync(path.join(dir, file))) throw new Error(`Missing portable guide file: ${file}`);
    }
    const count = checkDocs(dir, ['README.md', ...pages]);
    console.log(`Checked ${count} local links in ${dir}`);
  }
}

if (require.main === module) {
  if (process.argv[2]) checkPortable(path.resolve(process.argv[2]));
  else {
    const root = path.resolve(__dirname, '..');
    const pages = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*.md'], {
      cwd: root,
      encoding: 'utf8',
    })
      .split(/\r?\n/)
      .filter(file => file && fs.existsSync(path.join(root, file)));
    console.log(`Checked ${checkDocs(root, pages)} local links in ${pages.length} Markdown files`);
  }
}

module.exports = { mapLinks, checkPortable };
