#!/usr/bin/env node
// Eventures fiyat servisi.
// data/symbols.json içindeki her sembol için stockanalysis.com geçmiş fiyat sayfasını okur,
// günlük kapanışları data/prices.json içine ekler (eski tarihler korunur, geçmiş zamanla uzar).
// Kullanım:  node scripts/update-prices.mjs
// Gereken: Node 20+ (yerleşik fetch). Bağımlılık yok.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SYMBOLS = path.join(ROOT, 'data', 'symbols.json');
const PRICES = path.join(ROOT, 'data', 'prices.json');
const MARKET = path.join(ROOT, 'data', 'market.json');
const BREADTH_HIST = path.join(ROOT, 'data', 'breadth-history.json');
const KEEP_SESSIONS = 270; // a little over a year of trading days
const DELAY_MS = 2000; // siteye yük bindirmemek için istekler arası bekleme

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

const strip = (s) =>
  s
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

export function toISO(s) {
  s = s.trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})$/);
  if (m && MONTHS[m[1].toLowerCase()]) return `${m[3]}-${String(MONTHS[m[1].toLowerCase()]).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}
const toNum = (s) => {
  const v = Number(String(s).replace(/[$,\s]/g, ''));
  return Number.isFinite(v) && v > 0 ? v : null;
};

/** Parse the first price-history table in a stockanalysis.com history page. Returns [[YYYY-MM-DD, close], ...] ascending. */
export function parseHistory(html) {
  const tables = [...html.matchAll(/<table[\s\S]*?<\/table>/gi)].map((m) => m[0]);
  for (const t of tables) {
    const rows = [...t.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) =>
      [...m[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => strip(c[1])),
    );
    const header = rows.find((r) => r.some((x) => /^close$/i.test(x)));
    if (!header) continue;
    const ci = header.findIndex((x) => /^close$/i.test(x));
    const di = Math.max(
      0,
      header.findIndex((x) => /^date$/i.test(x)),
    );
    const out = new Map();
    for (const r of rows) {
      if (r === header || r.length <= ci) continue;
      const d = toISO(r[di] || '');
      const c = toNum(r[ci]);
      if (d && c) out.set(d, Math.round(c * 100) / 100);
    }
    if (out.size) return [...out].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }
  return [];
}

export function parseName(html, sym) {
  const t = html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? '';
  const m = strip(t).match(/^(.*?)\s*\(([A-Z0-9.\-]+)\)/);
  return m && m[2].toUpperCase() === sym ? m[1].trim() : null;
}

export function merge(a = [], b = []) {
  const m = new Map(a);
  b.forEach(([d, c]) => m.set(d, c));
  return [...m].sort((x, y) => (x[0] < y[0] ? -1 : 1));
}

/** Count rising / falling stocks from a stockanalysis.com index list page (e.g. /list/sp-500-stocks/). */
export function parseBreadth(html) {
  for (const t of [...html.matchAll(/<table[\s\S]*?<\/table>/gi)].map((m) => m[0])) {
    const rows = [...t.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) =>
      [...m[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => strip(c[1])),
    );
    const header = rows.find((r) => r.some((x) => /^%\s*change$/i.test(x) || /^change\s*%$/i.test(x)));
    if (!header) continue;
    const ci = header.findIndex((x) => /^%\s*change$/i.test(x) || /^change\s*%$/i.test(x));
    let up = 0,
      down = 0,
      unchanged = 0;
    for (const r of rows) {
      if (r === header || r.length <= ci) continue;
      const v = Number(String(r[ci]).replace(/[%+,\s]/g, ''));
      if (!Number.isFinite(v)) continue;
      if (v > 0) up++;
      else if (v < 0) down++;
      else unchanged++;
    }
    if (up + down + unchanged > 0) return { up, down, unchanged };
  }
  return null;
}

/** Symbol → last price from a stockanalysis list page (columns "Symbol" and "Stock Price" / "Price"). */
export function parseListPrices(html) {
  for (const t of [...html.matchAll(/<table[\s\S]*?<\/table>/gi)].map((m) => m[0])) {
    const rows = [...t.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) =>
      [...m[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => strip(c[1])),
    );
    const header = rows.find((r) => r.some((x) => /^symbol$/i.test(x)) && r.some((x) => /^(stock\s*)?price$/i.test(x)));
    if (!header) continue;
    const si = header.findIndex((x) => /^symbol$/i.test(x));
    const pi = header.findIndex((x) => /^(stock\s*)?price$/i.test(x));
    const out = {};
    for (const r of rows) {
      if (r === header || r.length <= Math.max(si, pi)) continue;
      const sym = String(r[si]).trim().toUpperCase();
      const px = toNum(r[pi]);
      if (/^[A-Z][A-Z0-9.\-]{0,9}$/.test(sym) && px) out[sym] = px;
    }
    if (Object.keys(out).length) return out;
  }
  return null;
}

/**
 * Up / down counts over a period from the stored daily closes of an index's members.
 * hist: { symbols: [...], days: { 'YYYY-MM-DD': [price per symbol or null] } }.
 * Compares the latest day with the day `back` sessions earlier (or the last close of the previous year for 'YTD').
 */
export function periodBreadth(hist, key, back) {
  const dates = Object.keys(hist.days).sort();
  if (dates.length < 2) return null;
  const last = dates.at(-1);
  let from = null;
  if (key === 'YTD') from = [...dates].reverse().find((d) => d.slice(0, 4) < last.slice(0, 4)) ?? null;
  else if (dates.length > back) from = dates[dates.length - 1 - back];
  if (!from) return null;
  const a = hist.days[from];
  const b = hist.days[last];
  let up = 0,
    down = 0,
    unchanged = 0;
  hist.symbols.forEach((_, i) => {
    if (!(a[i] > 0) || !(b[i] > 0)) return;
    if (b[i] > a[i]) up++;
    else if (b[i] < a[i]) down++;
    else unchanged++;
  });
  return up + down + unchanged ? { from, up, down, unchanged } : null;
}

/** Adds today's closes of one index's members to the history (aligned to a growing symbol list), trimmed to KEEP_SESSIONS. */
export function addToHistory(hist, date, priceMap, keep = KEEP_SESSIONS) {
  hist = hist ?? { symbols: [], days: {} };
  for (const sym of Object.keys(priceMap)) if (!hist.symbols.includes(sym)) hist.symbols.push(sym);
  hist.days[date] = hist.symbols.map((sym) => priceMap[sym] ?? null);
  const dates = Object.keys(hist.days).sort();
  for (const d of dates.slice(0, Math.max(0, dates.length - keep))) delete hist.days[d];
  return hist;
}

/** Latest two VIX closes from FRED's public CSV (series VIXCLS). */
export function parseFredCsv(csv) {
  const rows = csv
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.split(','))
    .filter((r) => r[1] && r[1] !== '.');
  if (!rows.length) return null;
  const last = rows.at(-1);
  const prev = rows.at(-2);
  return { date: last[0], value: Number(last[1]), prev: prev ? Number(prev[1]) : null };
}

const dayChange = (series) => (series && series.length > 1 ? series.at(-1)[1] / series.at(-2)[1] - 1 : null);

async function getText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; EventuresPriceBot/1.0)' } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

/** Builds data/market.json: index moves (SPY, QQQ), rising vs falling stocks, VIX. Each part is optional. */
async function buildMarket(prices) {
  const spy = prices.SPY?.series;
  const qqq = prices.QQQ?.series;
  const asOf = spy?.at(-1)?.[0] ?? new Date().toISOString().slice(0, 10);
  const indices = [];
  if (dayChange(spy) != null) indices.push({ name: 'S&P 500 (SPY)', level: null, chg: dayChange(spy) });
  if (dayChange(qqq) != null) indices.push({ name: 'Nasdaq-100 (QQQ)', level: null, chg: dayChange(qqq) });
  const breadth = [];
  let hist = {};
  try {
    hist = JSON.parse(await readFile(BREADTH_HIST, 'utf8'));
  } catch {}
  for (const [name, url] of [
    ['S&P 500', 'https://stockanalysis.com/list/sp-500-stocks/'],
    ['Nasdaq-100', 'https://stockanalysis.com/list/nasdaq-100-stocks/'],
  ]) {
    try {
      await new Promise((r) => setTimeout(r, DELAY_MS));
      const html = await getText(url);
      const b = parseBreadth(html);
      if (b) breadth.push({ name, ...b });
      console.log(b ? `✓ ${name}: ${b.up} yükselen, ${b.down} düşen` : `✗ ${name}: tablo bulunamadı`);
      const px = parseListPrices(html);
      if (px) hist[name] = addToHistory(hist[name], asOf, px);
    } catch (e) {
      console.warn(`✗ ${name}: ${e.message}`);
    }
  }
  await writeFile(BREADTH_HIST, JSON.stringify(hist));
  // weekly / monthly / YTD / yearly up-down counts from the stored closes (appear as history builds up)
  const breadthBy = {};
  for (const [key, back] of [
    ['1W', 5],
    ['1M', 21],
    ['YTD', 0],
    ['1Y', 252],
  ]) {
    const items = [];
    let from = null;
    for (const [name, h] of Object.entries(hist)) {
      const r = periodBreadth(h, key, back);
      if (r) {
        items.push({ name, up: r.up, down: r.down, unchanged: r.unchanged });
        from = r.from;
      }
    }
    if (items.length) breadthBy[key] = { from, items };
  }
  const historyDays = Math.max(0, ...Object.values(hist).map((h) => Object.keys(h.days).length));
  let vix = null;
  try {
    const v = parseFredCsv(await getText('https://fred.stlouisfed.org/graph/fredgraph.csv?id=VIXCLS'));
    if (v) vix = { value: v.value, prev: v.prev };
    console.log(v ? `✓ VIX ${v.value} (${v.date})` : '✗ VIX okunamadı');
  } catch (e) {
    console.warn(`✗ VIX: ${e.message}`);
  }
  return { asOf, source: 'stockanalysis.com (endeks fonları, hisse listeleri) · FRED (VIX)', indices, vix, breadth, breadthBy, historyDays };
}

const urlFor = ({ symbol, kind }) => `https://stockanalysis.com/${kind === 'etf' ? 'etf' : 'stocks'}/${symbol.toLowerCase()}/history/`;

/** Borsa Istanbul symbols (THYAO.IS, XU100.IS) are not on stockanalysis.com; their daily closes come from Yahoo Finance. */
const isYahoo = (sym) => /\.IS$/.test(sym);
async function yahooHistory(sym) {
  const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1y&interval=1d`, {
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const r = (await res.json())?.chart?.result?.[0];
  if (!r) throw new Error('boş yanıt');
  const ts = r.timestamp ?? [];
  const cl = r.indicators?.quote?.[0]?.close ?? [];
  const out = new Map();
  ts.forEach((t, i) => {
    if (typeof cl[i] === 'number' && cl[i] > 0) out.set(new Date(t * 1000).toISOString().slice(0, 10), Math.round(cl[i] * 100) / 100);
  });
  // today's point is a live price while Borsa Istanbul is still open (closes 18:00 Istanbul = 15:00 UTC)
  const today = new Date().toISOString().slice(0, 10);
  if (out.has(today) && new Date().getUTCHours() < 16) out.delete(today);
  return { series: [...out].sort((a, b) => (a[0] < b[0] ? -1 : 1)), name: r.meta?.longName || r.meta?.shortName || null };
}

async function main() {
  const symbols = JSON.parse(await readFile(SYMBOLS, 'utf8'));
  let file = { prices: {} };
  try {
    file = JSON.parse(await readFile(PRICES, 'utf8'));
  } catch {}
  const prices = file.prices ?? {};
  let ok = 0;
  const failed = [];

  for (const [i, s] of symbols.entries()) {
    const sym = s.symbol.toUpperCase();
    if (i) await new Promise((r) => setTimeout(r, DELAY_MS));
    try {
      if (isYahoo(sym)) {
        const y = await yahooHistory(sym);
        if (!y.series.length) throw new Error('kapanış yok');
        const prev = prices[sym] ?? {};
        prices[sym] = {
          symbol: sym,
          name: s.name || prev.name || y.name || sym,
          sector: s.sector || prev.sector || '',
          kind: s.kind || prev.kind || 'stock',
          series: merge(prev.series, y.series),
        };
        ok++;
        console.log(`✓ ${sym}: ${y.series.length} gün (Yahoo), son ${y.series.at(-1).join(' ')}`);
        continue;
      }
      const res = await fetch(urlFor({ ...s, symbol: sym }), {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; EventuresPriceBot/1.0)', Accept: 'text/html' },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const html = await res.text();
      const series = parseHistory(html);
      if (!series.length) throw new Error('tablo bulunamadı');
      const prev = prices[sym] ?? {};
      prices[sym] = {
        symbol: sym,
        name: s.name || prev.name || parseName(html, sym) || sym,
        sector: s.sector || prev.sector || '',
        kind: s.kind || prev.kind || 'stock',
        series: merge(prev.series, series),
      };
      ok++;
      console.log(`✓ ${sym}: ${series.length} gün okundu, toplam ${prices[sym].series.length}, son ${series.at(-1).join(' ')}`);
    } catch (e) {
      failed.push(sym);
      console.warn(`✗ ${sym}: ${e.message}`);
    }
  }

  if (!ok) {
    console.error('Hiçbir sembol güncellenemedi; prices.json değiştirilmedi.');
    process.exit(1);
  }
  const out = { updatedAt: new Date().toISOString(), source: 'stockanalysis.com · Yahoo Finance (Borsa İstanbul)', prices };
  await writeFile(PRICES, JSON.stringify(out));
  try {
    const market = await buildMarket(prices);
    await writeFile(MARKET, JSON.stringify(market, null, 2));
    console.log(`✓ market.json yazıldı (${market.asOf})`);
  } catch (e) {
    console.warn(`✗ market.json yazılamadı: ${e.message}`);
  }
  console.log(`Bitti: ${ok} güncellendi${failed.length ? `, başarısız: ${failed.join(', ')}` : ''}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
