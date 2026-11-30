'use strict';

const { spawn } = require('node:child_process');
const { splitSettings } = require('./settings');
const { renderEntriesToBlocks } = require('./render_html');

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_HTML_BYTES = 32 * 1024 * 1024;

// A live serialization rather than a second download. DOM mutations made by
// the application are present; cross-origin frame documents and closed shadow
// roots remain separate documents and cannot be serialized as markup here.
function serializeLiveHtml() {
  const doctype = document.doctype
    ? `<!DOCTYPE ${document.doctype.name}>\n`
    : '';
  return doctype + (document.documentElement ? document.documentElement.outerHTML : '');
}

// Turn inert returned markup into the same entry vocabulary PAGE view uses.
// DOMParser does not run scripts or event handlers. The parsed nodes are never
// attached to the live document, which is important because an HTML cleaner
// is allowed to retain markup that would execute if it were loaded.
function extractFilteredHtml(options) {
  const html = String(options && options.html || '');
  const sourceUrl = String(options && options.url || document.baseURI || 'about:blank');
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const baseElement = parsed.querySelector('base[href]');
  let baseUrl = sourceUrl;
  if (baseElement) {
    try { baseUrl = new URL(baseElement.getAttribute('href'), sourceUrl).href; } catch { /* source URL wins */ }
  }

  const SKIP = new Set(['script', 'style', 'template', 'noscript', 'head', 'meta', 'link', 'base']);
  const BLOCK = new Set(['address', 'article', 'aside', 'blockquote', 'dd', 'details', 'div', 'dl',
    'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'header', 'hr', 'li', 'main',
    'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th',
    'thead', 'tr', 'ul']);
  const out = [];
  let pending = '';
  let pendingBlock = true;
  let pendingParagraph = false;

  const clean = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const flush = () => {
    const text = clean(pending);
    if (text) out.push({ kind: 'text', text, block: pendingBlock, paragraph: pendingParagraph });
    pending = '';
    pendingBlock = false;
    pendingParagraph = false;
  };
  const addText = (text, block, paragraph) => {
    const value = clean(text);
    if (!value) return;
    if (block && pending) flush();
    pending += `${pending ? ' ' : ''}${value}`;
    pendingBlock = pendingBlock || block;
    pendingParagraph = pendingParagraph || paragraph;
  };
  const absolute = (value) => {
    try { return new URL(value, baseUrl).href; } catch { return value || ''; }
  };

  const walk = (node, startsBlock = false, paragraph = false) => {
    if (node.nodeType === Node.TEXT_NODE) {
      addText(node.nodeValue, startsBlock, paragraph);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName.toLowerCase();
    if (SKIP.has(tag)) return;
    if (tag === 'br') { flush(); pendingBlock = true; return; }
    if (/^h[1-6]$/.test(tag)) {
      flush();
      const text = clean(node.textContent);
      if (text) out.push({ kind: 'heading', text, level: Number(tag[1]), block: true });
      return;
    }
    if (tag === 'a' && node.hasAttribute('href')) {
      flush();
      const image = node.querySelector('img[alt]');
      const text = clean(node.textContent) || clean(image && image.getAttribute('alt'));
      if (text) out.push({ kind: 'link', role: 'link', text, href: absolute(node.getAttribute('href')), block: startsBlock });
      return;
    }
    if (tag === 'img') {
      flush();
      const text = clean(node.getAttribute('alt'));
      if (text) out.push({ kind: 'image', text, block: startsBlock });
      return;
    }
    if (tag === 'hr') { flush(); out.push({ kind: 'text', text: '---', block: true }); return; }

    const block = BLOCK.has(tag);
    const para = paragraph || tag === 'p' || tag === 'blockquote' || tag === 'li';
    if (block) flush();
    let first = true;
    for (const child of node.childNodes) {
      walk(child, startsBlock || (block && first), para);
      first = false;
    }
    if (block) { flush(); pendingBlock = true; }
  };

  walk(parsed.body || parsed.documentElement, true, false);
  flush();
  return out;
}

function commandArguments(spec, { url = '', title = '' } = {}) {
  const words = splitSettings(String(spec || ''));
  if (!words.length || !words[0]) throw new Error('--reader-command cannot be empty');
  const replace = (word) => word.replaceAll('{url}', url).replaceAll('{title}', title);
  return { command: replace(words[0]), args: words.slice(1).map(replace) };
}

function terminate(child) {
  if (!child || !child.pid) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }
}

function runHtmlPipe(spec, html, {
  url = '', title = '', env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = MAX_HTML_BYTES, spawnProcess = spawn,
} = {}) {
  const { command, args } = commandArguments(spec, { url, title });
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let child;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    try {
      child = spawnProcess(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'], detached: true,
        env: { ...env, TAWB_PAGE_URL: url, TAWB_PAGE_TITLE: title },
      });
    } catch (error) {
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      terminate(child);
      finish(new Error(`Reader command timed out after ${timeoutMs / 1000} seconds`));
    }, timeoutMs);
    const append = (current, chunk, name) => {
      if (current.length + chunk.length > maxBytes) {
        terminate(child);
        finish(new Error(`Reader command ${name} exceeded ${Math.floor(maxBytes / 1024 / 1024)} MB`));
        return current;
      }
      return Buffer.concat([current, chunk]);
    };
    child.once('error', (error) => finish(new Error(
      error && error.code === 'ENOENT' ? `Reader command not found: ${command}` : error.message)));
    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk, 'output'); });
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk, 'diagnostics'); });
    child.once('close', (code, signal) => {
      if (settled) return;
      const detail = stderr.toString('utf8').trim().split('\n')[0];
      if (code !== 0) {
        finish(new Error(`Reader command ${signal ? `was stopped by ${signal}` : `exited with status ${code}`}${detail ? `: ${detail}` : ''}`));
        return;
      }
      const output = stdout.toString('utf8');
      if (!output.trim()) { finish(new Error('Reader command returned no HTML')); return; }
      finish(null, output);
    });
    child.stdin.on('error', (error) => finish(error));
    child.stdin.end(html);
  });
}

async function filteredBlocks(page, html, url) {
  const entries = await page.evaluate(extractFilteredHtml, { html, url });
  return renderEntriesToBlocks(entries, null, { synthetic: true });
}

module.exports = {
  DEFAULT_TIMEOUT_MS, MAX_HTML_BYTES, commandArguments, extractFilteredHtml, filteredBlocks,
  runHtmlPipe, serializeLiveHtml,
};
