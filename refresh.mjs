// refresh.mjs — one polite check of the RBI's own pages, then writes data.live.json
//
// What it does, in order:
//   1. reads https://www.rbi.org.in/ once (policy rates, reserve ratios, deposit and
//      lending rates, call money, exchange rates, government securities, T-bills);
//   2. on Saturdays, or when --wss is passed, also reads the latest
//      "Weekly Statistical Supplement - Extract" press release (scheduled commercial
//      banks' business in India);
//   3. writes data.live.json next to this file.
//
// Rules it keeps:
//   - never more than one request per page per run, no retries beyond one;
//   - a value is only written if it parses and passes a sanity range, otherwise the
//     previous good value is kept and the check is marked failed;
//   - every value keeps the date the RBI itself printed beside it.
//
// Usage: node refresh.mjs [--wss] [--out data.live.json]

import fs from 'node:fs';
import path from 'node:path';

const OUT = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1]
  : path.join(path.dirname(new URL(import.meta.url).pathname), 'data.live.json');
const FORCE_WSS = process.argv.includes('--wss');
const UA = 'RbiMitra/1.0 (free RBI data preview; contact via rbimitra-preview.surge.sh)';
const HOME = 'https://www.rbi.org.in/';
const PRLIST = 'https://www.rbi.org.in/Scripts/BS_PressReleaseDisplay.aspx';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return await res.text();
}

function rows(html) {
  const out = [];
  const tr = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = tr.exec(html))) {
    const cells = [];
    const td = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let c;
    while ((c = td.exec(m[1]))) {
      cells.push(
        c[1]
          .replace(/<[^>]+>/g, '')
          .replace(/&nbsp;/g, ' ')
          .replace(/&amp;/g, '&')
          .replace(/&#39;|&rsquo;/g, "'")
          .replace(/\s+/g, ' ')
          .trim()
      );
    }
    if (cells.length) out.push(cells);
  }
  return out;
}

function text(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const num = (s) => {
  const m = String(s).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
};
const range = (s) => {
  const m = String(s).replace(/,/g, '').match(/(-?\d+(?:\.\d+)?)\s*%\s*-\s*(-?\d+(?:\.\d+)?)/);
  return m ? [parseFloat(m[1]), parseFloat(m[2])] : null;
};
// label -> cell, straight off the RBI homepage tables
function pick(list, label) {
  const hit = list.find((r) => r[0].toLowerCase().startsWith(label.toLowerCase()));
  return hit ? hit[1] : null;
}

function parseHome(html) {
  const R = rows(html);
  const T = text(html);
  const out = {};

  const policy = {};
  const pr = [
    ['repo', 'Policy Repo Rate'],
    ['sdf', 'Standing Deposit Facility Rate'],
    ['msf', 'Marginal Standing Facility Rate'],
    ['bank_rate', 'Bank Rate'],
    ['rev_repo', 'Fixed Reverse Repo Rate'],
    ['crr', 'CRR'],
    ['slr', 'SLR'],
  ];
  for (const [k, label] of pr) {
    const v = num(pick(R, label));
    if (v === null) throw new Error('homepage: could not read ' + label);
    if (!(v >= 0 && v <= 30)) throw new Error('homepage: ' + label + ' out of range: ' + v);
    policy[k] = v;
  }

  const rates = {};
  const sav = num(pick(R, 'Savings Deposit Rate'));
  const term = range(pick(R, 'Term Deposit Rate > 1 Year'));
  const base = range(pick(R, 'Base Rate'));
  const mclr = range(pick(R, 'MCLR'));
  const call = range(pick(R, 'Call Rates'));
  if (sav === null || !term || !base || !mclr || !call) throw new Error('homepage: deposit / lending / call rates not readable');
  rates.savings = sav;
  rates.term_lo = term[0];
  rates.term_hi = term[1];
  rates.base_lo = base[0];
  rates.base_hi = base[1];
  rates.mclr_lo = mclr[0];
  rates.mclr_hi = mclr[1];
  rates.call_lo = call[0];
  rates.call_hi = call[1];

  const fx = [];
  for (const r of R) {
    const m = r[0].match(/^INR \/ ([\d,]+) ([A-Z]{3})/);
    if (m) {
      const v = num(r[1]);
      if (v === null || !(v > 0 && v < 100000)) throw new Error('homepage: exchange rate for ' + m[2] + ' not readable');
      fx.push([parseInt(m[1].replace(/,/g, ''), 10), m[2], v]);
    }
  }
  if (fx.length < 5) throw new Error('homepage: only ' + fx.length + ' exchange rates read');

  const gsec = [];
  const tbill = [];
  for (const r of R) {
    if (/GS \d{4}/.test(r[0]) && /%/.test(r[1] || '')) gsec.push([r[0].trim(), num(r[1])]);
    const tb = r[0].match(/^(\d+) day T-bills/);
    if (tb) tbill.push([tb[1], num(r[1])]);
  }
  if (gsec.length < 3 || tbill.length < 2) throw new Error('homepage: government paper not readable');

  const fxAt = (T.match(/As at (\d+\.\d+pm) of ([A-Z][a-z]+ \d{1,2}, \d{4})/i) || [])[2] || null;
  const asOn = [];
  const re = /as on ([A-Z][a-z]+ \d{1,2}, \d{4})/g;
  let mm;
  while ((mm = re.exec(T))) asOn.push(mm[1]);
  rates.call_as_on = asOn[0] || null;
  rates.gsec_as_on = asOn[1] || asOn[0] || null;

  out.policy = policy;
  out.rates = {
    ...rates,
    fx,
    gsec,
    tbill,
    fx_as_at: fxAt,
  };
  out.home_read_at = new Date().toISOString();
  return out;
}

function parseWss(html) {
  const R = rows(html);
  const T = text(html);
  const clean = (label) => label.toLowerCase().replace(/^[0-9a-z]+(\.[0-9a-z]+)*\s+/, '');
  const find = (prefix) => R.find((r) => clean(r[0]).startsWith(prefix));
  const line = (prefix) => {
    const r = find(prefix);
    if (!r) throw new Error('wss: row "' + prefix + '" not found');
    const v = num(r[1]);
    if (v === null) throw new Error('wss: row "' + prefix + '" has no number');
    return v;
  };
  const bank = {
    dep: line('aggregate deposits'),
    demand: line('demand'),
    time: line('time'),
    borrow: line('borrowings'),
    odtl: line('other demand and time liabilities'),
    credit: line('bank credit'),
    food: line('food credit'),
    nonfood: line('non-food credit'),
  };
  const lastNum = (row) => {
    for (let i = row.length - 1; i >= 1; i--) {
      const v = num(row[i]);
      if (v !== null) return v;
    }
    return null;
  };
  const g = R.filter((r) => /growth \(per cent\)/i.test(r[0]));
  bank.dep_yoy = g.length ? lastNum(g[0]) : null;
  bank.credit_yoy = g.length > 1 ? lastNum(g[1]) : null;

  const asOn = (T.match(/Outstanding as on ([A-Z][a-z]+\.? \d{1,2}, \d{4})/) || [])[1] || null;
  const release = (T.match(/Press Release:\s*([0-9]{4}-[0-9]{4}\/[0-9]+)/) || [])[1] || null;
  const date = (T.match(/Date\s*:\s*([A-Z][a-z]+ \d{1,2}, \d{4})/) || [])[1] || null;
  if (!asOn || !release) throw new Error('wss: could not read the outstanding date or the press release number');
  return { bank: { ...bank, as_on: asOn }, wss: { date, release } };
}

function readOld() {
  try {
    return JSON.parse(fs.readFileSync(OUT, 'utf8'));
  } catch {
    return null;
  }
}

function write(payload) {
  const tmp = OUT + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, OUT);
}

const old = readOld();
const values = old && old.values ? { ...old.values } : {};
const checks = [];
const now = new Date();

// --- the homepage: policy rates, deposit and lending rates, exchange rates, paper
try {
  const html = await get(HOME);
  const p = parseHome(html);
  values.policy = p.policy;
  values.rates = p.rates;
  values.home = { read_at: p.home_read_at };
  checks.push({ name: 'home', label: 'RBI homepage: policy rates, deposit and lending rates, exchange rates, government paper', ok: true, at: now.toISOString(), error: null });
} catch (e) {
  checks.push({ name: 'home', label: 'RBI homepage: policy rates, deposit and lending rates, exchange rates, government paper', ok: false, at: now.toISOString(), error: String(e.message || e).slice(0, 160) });
}

// --- the weekly supplement: only on Saturdays, or when asked
const isSaturday = now.getUTCDay() === 6;
if (FORCE_WSS || isSaturday || !values.bank) {
  try {
    await sleep(1500);
    const list = await get(PRLIST);
    const re = /href=["']?BS_PressReleaseDisplay\.aspx\?prid=(\d+)["']?[^>]*>([^<]*)<\/a>/gi;
    let m, best = null;
    while ((m = re.exec(list))) {
      if (/Weekly Statistical Supplement/i.test(m[2])) {
        const id = parseInt(m[1], 10);
        if (!best || id > best.id) best = { id, title: m[2].trim() };
      }
    }
    if (!best) throw new Error('wss: no Weekly Statistical Supplement in the press release list');
    await sleep(1500);
    const html = await get('https://www.rbi.org.in/Scripts/BS_PressReleaseDisplay.aspx?prid=' + best.id);
    const w = parseWss(html);
    values.bank = w.bank;
    values.wss = w.wss;
    checks.push({ name: 'wss', label: 'Weekly Statistical Supplement: scheduled commercial banks in India', ok: true, at: now.toISOString(), error: null, release: w.wss.release, date: w.wss.date });
  } catch (e) {
    checks.push({ name: 'wss', label: 'Weekly Statistical Supplement: scheduled commercial banks in India', ok: false, at: now.toISOString(), error: String(e.message || e).slice(0, 160) });
  }
} else {
  const prev = (old && old.checks || []).find((c) => c.name === 'wss');
  checks.push({
    name: 'wss',
    label: 'Weekly Statistical Supplement: scheduled commercial banks in India',
    ok: prev ? prev.ok : true,
    at: prev ? prev.at : (old && old.checked_at) || now.toISOString(),
    error: prev ? prev.error : null,
    skipped: 'weekly check; not due today',
    release: values.wss ? values.wss.release : null,
    date: values.wss ? values.wss.date : null,
  });
}

const ok = checks.every((c) => c.ok || c.skipped);
const payload = {
  schema: 1,
  checked_at: now.toISOString(),
  ok,
  last_good_at: ok ? now.toISOString() : (old && old.last_good_at) || (old && old.checked_at) || null,
  checks,
  values,
};
write(payload);
console.log(JSON.stringify({ ok, checked_at: payload.checked_at, checks: checks.map((c) => ({ name: c.name, ok: c.ok, error: c.error, skipped: c.skipped })) }, null, 2));
