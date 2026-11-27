/**
 * Minimal, dependency-free XML reader/writer for Booking.com OTA messages.
 *
 * Supports elements, attributes, text, CDATA, comments, processing
 * instructions and the five predefined entities plus numeric references.
 * DOCTYPE / external entities are rejected outright (XXE-safe by design).
 * Namespace prefixes are stripped from element names (`ota:Foo` -> `Foo`).
 */
import { OtaError, ErrorCategory } from '../../errors.js';

const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e];
  });
}

const malformed = (detail) => new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail: `XML: ${detail}` });

/** @returns {{name:string, attrs:Record<string,string>, children:any[], text:string}} root element */
export function parseXml(input) {
  if (typeof input !== 'string' || !input.trim()) throw malformed('empty document');
  if (/<!DOCTYPE/i.test(input) || /<!ENTITY/i.test(input)) throw malformed('DOCTYPE/ENTITY not allowed');
  const src = input;
  let i = 0;
  const root = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  const comments = [];

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      const tail = src.slice(i);
      if (tail.trim()) stack[stack.length - 1].text += decodeEntities(tail);
      break;
    }
    if (lt > i) {
      const t = src.slice(i, lt);
      if (stack.length > 1) stack[stack.length - 1].text += decodeEntities(t);
      else if (t.trim()) throw malformed('text outside root');
    }
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end === -1) throw malformed('unterminated comment');
      comments.push(src.slice(lt + 4, end));
      i = end + 3; continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end === -1) throw malformed('unterminated CDATA');
      stack[stack.length - 1].text += src.slice(lt + 9, end);
      i = end + 3; continue;
    }
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end === -1) throw malformed('unterminated processing instruction');
      i = end + 2; continue;
    }
    const gt = findTagEnd(src, lt + 1);
    if (gt === -1) throw malformed('unterminated tag');
    const raw = src.slice(lt + 1, gt);
    i = gt + 1;
    if (raw[0] === '/') {
      const name = localName(raw.slice(1).trim());
      const open = stack.pop();
      if (!open || open === root || open.name !== name) throw malformed(`mismatched closing tag </${name}>`);
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const body = selfClosing ? raw.slice(0, -1) : raw;
    const m = /^([^\s/>]+)/.exec(body);
    if (!m) throw malformed('bad tag');
    const el = { name: localName(m[1]), attrs: parseAttrs(body.slice(m[1].length)), children: [], text: '' };
    const parent = stack[stack.length - 1];
    if (parent === root && root.children.length) throw malformed('multiple root elements');
    parent.children.push(el);
    if (!selfClosing) stack.push(el);
  }
  if (stack.length !== 1) throw malformed(`unclosed element <${stack[stack.length - 1].name}>`);
  if (root.children.length !== 1) throw malformed('no root element');
  const doc = root.children[0];
  doc.comments = comments;
  return doc;
}

function findTagEnd(src, from) {
  let q = null;
  for (let j = from; j < src.length; j++) {
    const c = src[j];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '>') return j;
  }
  return -1;
}

function localName(n) {
  const k = n.indexOf(':');
  return k === -1 ? n : n.slice(k + 1);
}

function parseAttrs(s) {
  const attrs = {};
  const re = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(s))) {
    const name = m[1];
    if (name.startsWith('xmlns')) continue;
    attrs[localName(name)] = decodeEntities(m[3] ?? m[4] ?? '');
  }
  return attrs;
}

/** First child with name. */
export const child = (el, name) => el?.children?.find((c) => c.name === name) ?? null;
/** All children with name. */
export const children = (el, name) => el?.children?.filter((c) => c.name === name) ?? [];
/** Walk a path of element names, returning the first match. */
export function path(el, ...names) {
  let cur = el;
  for (const n of names) { cur = child(cur, n); if (!cur) return null; }
  return cur;
}
/** Walk a path, returning all matches at the final step. */
export function pathAll(el, ...names) {
  let cur = [el];
  for (const n of names) cur = cur.flatMap((c) => children(c, n));
  return cur;
}
export const text = (el) => (el?.text ?? '').trim() || null;

export function escapeXml(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);
}
