'use strict';

const MIN_VARIANT = 4;

function base64Variants(buf) {
  const out = new Set();
  for (let k = 0; k < 3; k++) {
    let enc = Buffer.concat([Buffer.alloc(k), buf]).toString('base64').replace(/=+$/, '');
    const drop = k === 0 ? 0 : k === 1 ? 2 : 3;
    enc = enc.slice(drop);
    if ((k + buf.length) % 3 !== 0) enc = enc.slice(0, -1);
    if (enc.length >= MIN_VARIANT) {
      out.add(enc);
      out.add(enc.replace(/\+/g, '-').replace(/\//g, '_'));
    }
  }
  const padded = buf.toString('base64');
  out.add(padded);
  out.add(padded.replace(/\+/g, '-').replace(/\//g, '_'));
  return out;
}

function variantsOf(value) {
  const raw = String(value == null ? '' : value);
  const out = new Set();
  if (!raw) return [];
  const buf = Buffer.from(raw, 'utf8');
  out.add(raw);
  out.add(raw.trim());
  for (const b of base64Variants(buf)) out.add(b);
  out.add(encodeURIComponent(raw));
  out.add(encodeURIComponent(raw).replace(/%20/g, '+'));
  out.add(encodeURI(raw));
  out.add(JSON.stringify(raw).slice(1, -1));
  out.add(buf.toString('hex'));
  out.add(buf.toString('hex').toUpperCase());
  if (/[\r\n]/.test(raw)) {
    out.add(raw.replace(/\r?\n/g, '\r\n'));
    out.add(raw.replace(/\r?\n/g, '\n'));
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (t.length >= 8) out.add(t);
    }
  }
  return [...out].filter((v) => v && v.length >= MIN_VARIANT);
}

function buildRules(secrets) {
  const rules = [];
  const seen = new Set();
  for (const s of secrets || []) {
    if (!s || !s.name || typeof s.value !== 'string' || !s.value) continue;
    for (const v of variantsOf(s.value)) {
      const key = `${s.name}\u0000${v}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rules.push({ name: s.name, variant: v });
    }
  }
  rules.sort((a, b) => b.variant.length - a.variant.length);
  return rules;
}

function redactWithRules(text, rules) {
  let out = String(text == null ? '' : text);
  const hit = new Set();
  for (const r of rules) {
    if (out.indexOf(r.variant) < 0) continue;
    hit.add(r.name);
    out = out.split(r.variant).join(`***${r.name}***`);
  }
  return { text: out, names: [...hit] };
}

function redactText(text, secrets) {
  return redactWithRules(text, buildRules(secrets)).text;
}

function maxVariantLength(rules) {
  let n = 0;
  for (const r of rules) if (r.variant.length > n) n = r.variant.length;
  return n;
}

module.exports = { variantsOf, buildRules, redactWithRules, redactText, maxVariantLength, MIN_VARIANT };
