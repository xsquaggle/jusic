'use strict';
/**
 * Just enough HTML parsing to read lyrics off a Genius page, without a
 * dependency. It builds a forgiving element tree (unclosed tags, stray closing
 * tags and void elements are all fine), skips scripts and styles (Genius pages
 * carry several hundred KB of JSON in them), and decodes entities.
 *
 * Regular expressions alone can't do this job: the lyrics containers hold
 * nested <div>s, so finding where a container ends needs real nesting.
 */

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'noscript', 'template']);

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', sbquo: '‚', bdquo: '„',
  hellip: '…', mdash: '—', ndash: '–', shy: '', zwj: '', zwnj: '', lrm: '', rlm: '',
  copy: '©', reg: '®', trade: '™', deg: '°', middot: '·', bull: '•',
  iexcl: '¡', iquest: '¿', laquo: '«', raquo: '»', times: '×', divide: '÷',
  agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ', ccedil: 'ç',
  egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì', iacute: 'í', icirc: 'î', iuml: 'ï',
  ntilde: 'ñ', ograve: 'ò', oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø',
  ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü', yacute: 'ý', yuml: 'ÿ', szlig: 'ß',
  Agrave: 'À', Aacute: 'Á', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å', AElig: 'Æ', Ccedil: 'Ç',
  Egrave: 'È', Eacute: 'É', Ecirc: 'Ê', Euml: 'Ë', Igrave: 'Ì', Iacute: 'Í', Icirc: 'Î', Iuml: 'Ï',
  Ntilde: 'Ñ', Ograve: 'Ò', Oacute: 'Ó', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', Oslash: 'Ø',
  Ugrave: 'Ù', Uacute: 'Ú', Ucirc: 'Û', Uuml: 'Ü', Yacute: 'Ý',
};

function decodeEntities(s) {
  if (!s || s.indexOf('&') === -1) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
      return String.fromCodePoint(code);
    }
    return Object.prototype.hasOwnProperty.call(NAMED, body) ? NAMED[body] : whole;
  });
}

function parseAttrs(src) {
  const attrs = {};
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(src))) {
    const name = m[1].toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    if (!(name in attrs)) attrs[name] = decodeEntities(value);
  }
  return attrs;
}

/**
 * @param {string} html
 * @returns {{tag: string, attrs: object, children: Array}} the root node.
 *   Element nodes are `{ tag, attrs, children, parent }`, text nodes `{ text }`
 *   (already entity-decoded).
 */
function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const len = html.length;
  let i = 0;

  const pushText = (raw) => {
    if (raw) top().children.push({ text: decodeEntities(raw) });
  };

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) { pushText(html.slice(i)); break; }
    if (lt > i) pushText(html.slice(i, lt));

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {   // doctype, CDATA, processing instruction
      const end = html.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    const close = html[lt + 1] === '/';
    const nameMatch = /^[a-zA-Z][a-zA-Z0-9:-]*/.exec(html.slice(lt + (close ? 2 : 1), lt + (close ? 2 : 1) + 64));
    if (!nameMatch) {                                       // a bare "<" in text
      pushText('<');
      i = lt + 1;
      continue;
    }
    const tag = nameMatch[0].toLowerCase();

    // Find the end of the tag, stepping over quoted attribute values (which may contain ">").
    let j = lt + 1;
    let quote = null;
    for (; j < len; j++) {
      const ch = html[j];
      if (quote) { if (ch === quote) quote = null; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
    }
    const tagSrc = html.slice(lt, Math.min(j + 1, len));
    i = j + 1;

    if (close) {
      // Close the nearest open element of that name; ignore strays.
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].tag === tag) { stack.length = k; break; }
      }
      continue;
    }

    const attrSrc = tagSrc.slice(1 + tag.length).replace(/\/?>$/, '');
    const node = { tag, attrs: parseAttrs(attrSrc), children: [], parent: top() };
    top().children.push(node);

    if (RAW_TEXT.has(tag)) {
      // Skip to the matching close tag; the content is never markup.
      const endRe = new RegExp('</' + tag + '\\s*>', 'ig');
      endRe.lastIndex = i;
      const m = endRe.exec(html);
      const end = m ? m.index : len;
      if (tag === 'title' || tag === 'textarea') pushTextInto(node, html.slice(i, end));
      i = m ? m.index + m[0].length : len;
      continue;
    }
    if (VOID.has(tag) || /\/>$/.test(tagSrc)) continue;
    stack.push(node);
  }
  return root;
}

function pushTextInto(node, raw) {
  if (raw) node.children.push({ text: decodeEntities(raw) });
}

/** Every element (depth first, document order) for which `test(node)` is true. */
function findAll(node, test, out = []) {
  for (const child of node.children || []) {
    if (!child.tag) continue;
    if (test(child)) out.push(child);
    findAll(child, test, out);
  }
  return out;
}

/** All text under a node, whitespace collapsed the way a browser would. */
function textContent(node) {
  let out = '';
  const walk = (n) => {
    for (const c of n.children || []) {
      if (c.text != null) out += c.text;
      else if (!RAW_TEXT.has(c.tag) || c.tag === 'title') walk(c);
    }
  };
  walk(node);
  return out.replace(/\s+/g, ' ').trim();
}

module.exports = { parseHtml, findAll, textContent, decodeEntities };
