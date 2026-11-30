// Generated from src/html_pipe.js extractFilteredHtml; update with tools/update_crystal_assets.js.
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
