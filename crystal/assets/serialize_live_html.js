// Generated from src/html_pipe.js serializeLiveHtml; update with tools/update_crystal_assets.js.
function serializeLiveHtml() {
  const doctype = document.doctype
    ? `<!DOCTYPE ${document.doctype.name}>\n`
    : '';
  return doctype + (document.documentElement ? document.documentElement.outerHTML : '');
}
