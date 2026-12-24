'use strict';
/**
 * أثر — بحث بالرقم على كل المنصات. مجاني، بدون مفاتيح مدفوعة.
 * GET  /health
 * GET  /lookup?number=9665xxxxxxx
 * POST /lookup {"number":"..."}
 * GET  /probe?q=...            (تشخيص: حالة كل مصدر لأي استعلام)
 * بيتبعت الرقم بس — مفيش أي بيانات تانية من الموبايل.
 */
const http = require('http');

const PORT = process.env.PORT || 8080;

// مصدر واحد لكل منصة/محرك. كلهم بيتشغلوا بالتوازي وكل واحد له timeout قصير.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const TIMEOUT = Number(process.env.SRC_TIMEOUT || 4000);

function dec(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ').trim();
}

function abs(href, base) {
  try {
    if (!href) return '';
    if (href.startsWith('//')) return 'https:' + href;
    return new URL(href, base).toString();
  } catch (_) { return ''; }
}

async function fetchText(url, headers = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      signal: ctrl.signal, redirect: 'follow',
      headers: { 'user-agent': UA, 'accept': 'text/html,application/json,*/*;q=0.8', 'accept-language': 'ar,en;q=0.8', ...headers },
    });
    const body = await res.text();
    return { status: res.status, body, ms: Date.now() - started };
  } catch (e) {
    return { status: 0, body: '', ms: Date.now() - started, error: String((e && e.message) || e) };
  } finally { clearTimeout(t); }
}

/* ---------- parsers ---------- */
function parseBingHtml(body) {
  const out = [];
  const parts = body.split('<li class="b_algo"');
  for (let i = 1; i < parts.length; i++) {
    const blk = parts[i].slice(0, 4000);
    const a = blk.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const p = blk.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    out.push({ url: abs(dec(a[1]), 'https://www.bing.com'), title: dec(a[2]), snippet: p ? dec(p[1]) : '' });
  }
  return out;
}

function parseDdg(body) {
  const out = [];
  const re = /<a[^>]+class="[^"]*result-link[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(body))) out.push({ url: abs(dec(m[1]), 'https://html.duckduckgo.com'), title: dec(m[2]), snippet: '' });
  return out;
}

function parseGenericAnchors(body, base, minTitle = 8) {
  const out = [];
  const re = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]{0,300}?)<\/a>/g;
  let m;
  while ((m = re.exec(body))) {
    const title = dec(m[2]);
    if (title.length < minTitle) continue;
    const url = abs(dec(m[1]), base);
    if (!/^https?:/.test(url)) continue;
    out.push({ url, title, snippet: '' });
  }
  return out;
}

function parseYandex(body) {
  const out = [];
  const re = /<a[^>]+class="[^"]*Link[^"]*"[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]{0,300}?)<\/a>/g;
  let m;
  while ((m = re.exec(body))) out.push({ url: m[1], title: dec(m[2]), snippet: '' });
  if (!out.length) return parseGenericAnchors(body, 'https://yandex.com', 12);
  return out;
}

function parseYouTube(body) {
  const out = [];
  const re = /"videoRenderer":\{"videoId":"([A-Za-z0-9_-]{8,})"[\s\S]{0,600}?"title":\{"runs":\[\{"text":"([^"]{3,200})"/g;
  let m;
  while ((m = re.exec(body))) out.push({ url: 'https://www.youtube.com/watch?v=' + m[1], title: dec(m[2].replace(/\\u0026/g, '&')), snippet: '' });
  if (!out.length) {
    const re2 = /"channelRenderer":\{[\s\S]{0,400}?"title":\{"simpleText":"([^"]{2,120})"[\s\S]{0,300}?"canonicalBaseUrl":"([^"]+)"/g;
    while ((m = re2.exec(body))) out.push({ url: 'https://www.youtube.com' + m[2], title: dec(m[1]), snippet: '' });
  }
  return out;
}

function parseInstagramJson(body) {
  try {
    const j = JSON.parse(body);
    return (j.users || []).map(u => ({
      url: 'https://www.instagram.com/' + (u.user && u.user.username ? u.user.username : ''),
      title: (u.user && u.user.full_name ? u.user.full_name + ' (@' + u.user.username + ')' : (u.user && u.user.username) || ''),
      snippet: '',
    })).filter(x => x.url.length > 30);
  } catch (_) { return []; }
}

/* ---------- sources ---------- */
const q = encodeURIComponent;
function siteQuery(site, number) { return `${site}%20%22${number}%22`; }

const SOURCES = [
  // محركات بحث
  { id: 'google', label: 'Google', platform: 'Google', kind: 'engine',
    url: n => `https://www.google.com/search?q=${q('"' + n + '"')}&num=20&gbv=1&hl=ar`, parse: b => parseGenericAnchors(b, 'https://www.google.com', 10) },
  { id: 'bing', label: 'Bing', platform: 'Bing', kind: 'engine',
    url: n => `https://www.bing.com/search?q=${q('"' + n + '"')}&count=20`, parse: parseBingHtml },
  { id: 'duckduckgo', label: 'DuckDuckGo', platform: 'DuckDuckGo', kind: 'engine',
    url: n => `https://html.duckduckgo.com/html/?q=${q('"' + n + '"')}`, parse: parseDdg },
  { id: 'yandex', label: 'Yandex', platform: 'Yandex', kind: 'engine',
    url: n => `https://yandex.com/search/?text=${q('"' + n + '"')}`, parse: parseYandex },

  // الشبكات — عن طريق بحث الموقع جوه Bing (المواقع نفسها بتحجب السيرفرات)
  { id: 'facebook', label: 'Facebook', platform: 'Facebook', kind: 'social',
    url: n => `https://www.bing.com/search?q=${siteQuery('site%3Afacebook.com', n)}&count=15`, parse: parseBingHtml },
  { id: 'instagram', label: 'Instagram', platform: 'Instagram', kind: 'social',
    url: n => `https://www.bing.com/search?q=${siteQuery('site%3Ainstagram.com', n)}&count=15`, parse: parseBingHtml },
  { id: 'tiktok', label: 'TikTok', platform: 'TikTok', kind: 'social',
    url: n => `https://www.bing.com/search?q=${siteQuery('site%3Atiktok.com', n)}&count=15`, parse: parseBingHtml },
  { id: 'linkedin', label: 'LinkedIn', platform: 'LinkedIn', kind: 'social',
    url: n => `https://www.bing.com/search?q=${siteQuery('site%3Alinkedin.com', n)}&count=15`, parse: parseBingHtml },
  { id: 'twitter', label: 'X / Twitter', platform: 'X', kind: 'social',
    url: n => `https://www.bing.com/search?q=${siteQuery('(site%3Atwitter.com+OR+site%3Ax.com)', n)}&count=15`, parse: parseBingHtml },
  { id: 'snapchat', label: 'Snapchat', platform: 'Snapchat', kind: 'social',
    url: n => `https://www.bing.com/search?q=${siteQuery('site%3Asnapchat.com', n)}&count=15`, parse: parseBingHtml },
  { id: 'pinterest', label: 'Pinterest', platform: 'Pinterest', kind: 'social',
    url: n => `https://www.bing.com/search?q=${siteQuery('site%3Apinterest.com', n)}&count=15`, parse: parseBingHtml },
  { id: 'telegram', label: 'Telegram', platform: 'Telegram', kind: 'social',
    url: n => `https://www.bing.com/search?q=${siteQuery('site%3At.me', n)}&count=15`, parse: parseBingHtml },
  { id: 'youtube', label: 'YouTube', platform: 'YouTube', kind: 'social',
    url: n => `https://www.youtube.com/results?search_query=${q(n)}`, parse: parseYouTube },
  { id: 'instagram-direct', label: 'Instagram (بحث مباشر)', platform: 'Instagram', kind: 'social',
    url: n => `https://www.instagram.com/web/search/topsearch/?query=${q(n)}`, parse: parseInstagramJson,
    headers: { 'x-ig-app-id': '936619743392459', accept: 'application/json' } },

  // الأسواق
  { id: 'haraj', label: 'حراج', platform: 'Haraj', kind: 'market',
    url: n => `https://haraj.com.sa/search/${q(n)}/`, parse: b => parseGenericAnchors(b, 'https://haraj.com.sa', 12) },
  { id: 'olx', label: 'OLX', platform: 'OLX', kind: 'market',
    url: n => `https://www.olx.com.eg/en/items/q-${q(n)}`, parse: b => parseGenericAnchors(b, 'https://www.olx.com.eg', 12) },
  { id: 'dubizzle', label: 'Dubizzle', platform: 'Dubizzle', kind: 'market',
    url: n => `https://www.dubizzle.com.eg/en/search/?q=${q(n)}`, parse: b => parseGenericAnchors(b, 'https://www.dubizzle.com.eg', 12) },
  { id: 'opensooq', label: 'OpenSooq', platform: 'OpenSooq', kind: 'market',
    url: n => `https://eg.opensooq.com/en/search?searchTerm=${q(n)}`, parse: b => parseGenericAnchors(b, 'https://eg.opensooq.com', 12) },

  // الدلائل
  { id: 'google-maps', label: 'Google Maps', platform: 'Google Maps', kind: 'dir',
    url: n => `https://www.google.com/maps/search/${q(n)}?hl=ar`, parse: b => parseGenericAnchors(b, 'https://www.google.com/maps', 12) },
  { id: 'yellowpages-eg', label: 'YellowPages مصر', platform: 'YellowPages', kind: 'dir',
    url: n => `https://www.yellowpages.com.eg/en/search?what=${q(n)}`, parse: b => parseGenericAnchors(b, 'https://www.yellowpages.com.eg', 12) },
  { id: 'daleeli', label: 'دليل السعودية', platform: 'Daleeli', kind: 'dir',
    url: n => `https://www.daleeli.com/en/search?q=${q(n)}`, parse: b => parseGenericAnchors(b, 'https://www.daleeli.com', 12) },
  { id: 'yellowpages-uae', label: 'YellowPages الإمارات', platform: 'YellowPages UAE', kind: 'dir',
    url: n => `https://www.yellowpages-uae.com/search?q=${q(n)}`, parse: b => parseGenericAnchors(b, 'https://www.yellowpages-uae.com', 12) },
];


const CATEGORIES = [
  ['صالون وتجميل', /صالون|تجميل|كوافير|مكياج|حلاق|beauty|salon|barber/i],
  ['أكل وحلويات', /مطعم|كافيه|قهوة|حلويات|مخبز|بيكري|مشويات|restaurant|cafe|bakery|coffee|sweets/i],
  ['سيارات', /سيارات|ورشة|ميكانيكا|قطع غيار|car|auto|garage|spare parts/i],
  ['عقارات', /عقار|شقة|فيلا|إيجار|ايجار|real estate|apartment|villa|property/i],
  ['تشطيبات', /تشطيب|دهانات|سيراميك|رخام|جبس|finishing|paint|tiles|marble/i],
  ['نجارة ومطابخ', /نجار|نجارة|مطابخ|أثاث|اثاث|carpenter|kitchen|furniture/i],
  ['كهرباء وسباكة', /كهربا|سباكة|سباك|plumb|electric/i],
  ['تكييف وتبريد', /تكييف|تبريد|مكيفات|air condition|hvac/i],
  ['أجهزة إلكترونية', /موبايل|جوال|إلكترون|الكترون|لابتوب|كمبيوتر|mobile|electronics|laptop/i],
  ['ملابس وأزياء', /ملابس|أزياء|ازياء|عبايات|فساتين|أحذية|clothes|fashion|abaya|tailor|خياط/i],
  ['عطور وعناية', /عطور|عطر|بخور|عناية|perfume|fragrance|skincare|cosmetic/i],
  ['ذهب ومجوهرات', /ذهب|مجوهرات|ألماس|gold|jewel/i],
  ['رياضة ولياقة', /جيم|نادي|رياضة|لياقة|gym|fitness|coach/i],
  ['تعليم وتدريب', /تعليم|دورات|تدريب|مدرسة|أكاديمية|course|training|academy|school/i],
  ['صحة وعيادات', /عيادة|طبيب|دكتور|أسنان|صيدلية|مستشفى|clinic|doctor|dentist|pharmacy|hospital/i],
  ['شحن وتوصيل', /شحن|توصيل|نقل|moving|shipping|delivery|logistics/i],
  ['تنظيم حفلات', /حفلات|قاعة|أفراح|wedding|event/i],
  ['مكافحة حشرات وتنظيف', /مكافحة حشرات|تنظيف|نظافة|pest control|cleaning/i],
  ['مظلات وسواتر', /مظلات|سواتر|حداد|ألمنيوم|المنيوم|aluminum/i],
  ['هدايا واكسسوارات', /هدايا|اكسسوارات|إكسسوارات|gift|accessor/i],
  ['سفر وسياحة', /سفر|سياحة|طيران|حج|عمرة|travel|tour|umrah|hajj/i],
  ['خدمات عامة', /خدمات|مقاولات|صيانة|services|maintenance/i],
];
const CITIES = ['الرياض', 'جدة', 'مكة', 'المدينة المنورة', 'المدينة', 'الدمام', 'الخبر', 'الظهران', 'الطائف', 'تبوك',
  'بريدة', 'أبها', 'ابها', 'خميس مشيط', 'حائل', 'نجران', 'جيزان', 'الجبيل', 'ينبع', 'عنيزة', 'الخرج',
  'القاهرة', 'الجيزة', 'الإسكندرية', 'الاسكندرية', 'المنصورة', 'طنطا', 'أسيوط', 'اسيوط', 'الأقصر', 'أسوان',
  'بورسعيد', 'السويس', 'الإسماعيلية', 'الاسماعيلية', 'الزقازيق', 'بنها', 'شبرا', 'المعادي', 'المهندسين',
  'دبي', 'أبوظبي', 'ابوظبي', 'الشارقة', 'عجمان', 'رأس الخيمة', 'الفجيرة', 'أم القيوين',
  'الدوحة', 'الريان', 'الوكرة', 'الكويت', 'حولي', 'الفروانية', 'الجهراء',
  'المنامة', 'المحرق', 'الرفاع', 'مسقط', 'صلالة', 'صحار', 'نزوى'];
const COUNTRIES = [
  [/السعودي|saudi|ksa|riyadh|jeddah/i, 'السعودية'],
  [/الإمارات|الامارات|emirates|uae|dubai|abu dhabi/i, 'الإمارات'],
  [/مصر|egypt|cairo|alexandria/i, 'مصر'],
  [/الكويت|kuwait/i, 'الكويت'],
  [/قطر|qatar|doha/i, 'قطر'],
  [/البحرين|bahrain|manama/i, 'البحرين'],
  [/عمان|عُمان|oman|muscat/i, 'عمان'],
];

const digits = s => String(s == null ? '' : s).replace(/\D+/g, '');
function normalize(raw) {
  let d = digits(raw);
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length < 7 || d.length > 15) return null;
  return d;
}
function variants(d) {
  const out = new Set([d, d.slice(-9)]);
  if (/^(966|971|20)/.test(d) && d.length > 10) out.add('0' + d.replace(/^(966|971|20)/, ''));
  return [...out].filter(v => v.length >= 8);
}
const guessCategory = t => (CATEGORIES.find(([, re]) => re.test(t)) || [''])[0];
const guessCity = t => CITIES.find(c => t.includes(c)) || '';
const guessCountry = t => (COUNTRIES.find(([re]) => re.test(t)) || [, ''])[1];
function cleanName(title) {
  let t = String(title || '')
    .replace(/^\s*[\d\s()+\-]{6,}/, '')
    .replace(/[|•·]\s*(TikTok|Instagram|Facebook|LinkedIn|YouTube|X|Snapchat|Pinterest).*$/i, '')
    .replace(/\s*[-–]\s*(TikTok|Instagram|Facebook|LinkedIn|YouTube).*$/i, '')
    .replace(/\s+/g, ' ').trim();
  return t.length > 70 ? t.slice(0, 70).trim() : t;
}
const relevant = (text, vars) => { const d = digits(text); return !!d && vars.some(v => d.includes(v)); };

async function runSources(query, vars) {
  const settled = await Promise.all(SOURCES.map(async (s) => {
    const r = await fetchText(s.url(query), s.headers || {});
    let items = [];
    try { items = s.parse(r.body) || []; } catch (_) { items = []; }
    const kept = items
      .filter(it => it.url && it.title && it.title.length > 2)
      .filter(it => relevant(it.title + ' ' + it.snippet + ' ' + it.url, vars))
      .map(it => ({ ...it, platform: s.platform, source: s.id }));
    const status = kept.length ? 'ok'
      : (r.status >= 200 && r.status < 300 && items.length ? 'empty' : (r.status >= 200 && r.status < 300 ? 'no-results' : 'blocked'));
    return { id: s.id, label: s.label, platform: s.platform, kind: s.kind, http: r.status, parsed: items.length, kept: kept.length, ms: r.ms, status, items: kept };
  }));

  const seen = new Set();
  const results = [];
  for (const src of settled) {
    for (const it of src.items) {
      const key = it.url.replace(/[?#].*$/, '');
      if (seen.has(key)) continue;
      seen.add(key);
      const text = it.title + ' ' + it.snippet;
      results.push({
        source: src.id, sourceLabel: src.label, platform: it.platform,
        name: cleanName(it.title), title: it.title.slice(0, 200), snippet: (it.snippet || '').slice(0, 250), url: it.url,
        category: guessCategory(text), city: guessCity(text), country: guessCountry(text),
      });
      if (results.length >= 40) break;
    }
    if (results.length >= 40) break;
  }
  return { settled, results };
}

async function lookup(rawNumber) {
  const started = Date.now();
  const number = normalize(rawNumber);
  if (!number) return { ok: false, error: 'رقم غير صالح', results: [], sources: [] };
  const vars = variants(number);
  const [sourcesOut, waOut] = await Promise.all([
    runSources(number, vars),
    fetchWa(number).catch(() => null),
  ]);
  const { settled, results } = sourcesOut;
  const wa = waOut;
  const platforms = [...new Set(results.map(r => r.platform))];
  if (wa && wa.ok) platforms.push('WhatsApp');
  let best = results.find(r => r.name && r.name.length > 2 && !/^\d+$/.test(r.name)) || null;
  if (!best && wa && wa.ok) {
    best = {
      source: 'whatsapp', sourceLabel: 'WhatsApp', platform: 'WhatsApp',
      name: wa.name, title: wa.name, snippet: wa.description, url: 'https://wa.me/' + number,
      category: wa.business ? 'حساب أعمال' : '', city: '', country: '',
    };
  }
  return {
    ok: true, number, ms: Date.now() - started,
    found: results.length > 0 || !!(wa && wa.ok),
    wa,
    name: best ? best.name : '',
    category: (best && best.category) || '',
    city: (best && best.city) || '',
    country: (best && best.country) || '',
    platform: best ? best.platform : '',
    platforms,
    sources_found: settled.filter(s => s.kept > 0).length,
    link: best ? best.url : '',
    results,
    sources: settled.map(s => ({ id: s.id, label: s.label, platform: s.platform, kind: s.kind, http: s.http, parsed: s.parsed, kept: s.kept, ms: s.ms, status: s.status }))
      .concat(wa ? [{ id: 'whatsapp', label: 'WhatsApp', platform: 'WhatsApp', kind: 'social', http: wa.http, parsed: wa.ok ? 1 : 0, kept: wa.ok ? 1 : 0, ms: wa.ms, status: wa.ok ? 'ok' : (wa.http === 200 ? 'no-results' : 'blocked') }] : []),
  };
}


/* ---------- remote database (replaceable file, no deploy needed) ---------- */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const DB_KEY = String(process.env.DB_KEY || '');
const DB_URL = process.env.DB_URL || 'https://raw.githubusercontent.com/farhh1993-max/athar-lookup/main/accounts.json';
const DB_LOCAL = path.join(__dirname, 'accounts.json');
let dbCache = { at: 0, body: '', hash: '', count: 0, withPhone: 0, updated: '' };

async function loadDb() {
  if (dbCache.body && Date.now() - dbCache.at < 60000) return dbCache;
  let body = '';
  let updated = '';
  try {
    const r = await fetchText(DB_URL, { headers: { 'cache-control': 'no-cache' } });
    if (r.status === 200 && r.body && r.body.trim().startsWith('[')) {
      body = r.body;
      updated = new Date().toISOString();
    }
  } catch (_) { body = ''; }
  if (!body) {
    try {
      if (fs.existsSync(DB_LOCAL)) {
        body = fs.readFileSync(DB_LOCAL, 'utf8');
        updated = fs.statSync(DB_LOCAL).mtime.toISOString();
      }
    } catch (_) { body = ''; }
  }
  if (!body) throw new Error('no database available');
  const arr = JSON.parse(body);
  let withPhone = 0;
  for (const row of arr) if (row && row.phone) withPhone++;
  dbCache = {
    at: Date.now(),
    body,
    hash: crypto.createHash('sha256').update(body).digest('hex').slice(0, 20),
    count: arr.length,
    withPhone,
    updated,
  };
  return dbCache;
}


/* ---------- WhatsApp profile name (wa.me preview) ---------- */
function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();
}

async function fetchWa(number) {
  const started = Date.now();
  const r = await fetchText('https://wa.me/' + number, {
    headers: { 'accept-language': 'en-US,en;q=0.9' },
    timeout: 6000,
  });
  const html = r.body || '';
  const pick = (re) => {
    const m = html.match(re);
    return m ? decodeEntities(m[1]) : '';
  };
  const title = pick(/og:title"\s+content="([^"]*)"/i);
  const desc = pick(/og:description"\s+content="([^"]*)"/i);
  const img = pick(/og:image"\s+content="([^"]*)"/i);
  const business = /business account|حساب أعمال|compte professionnel|cuenta de empresa|geschäftskonto/i.test(desc);
  const hasName = title.length > 1 && !/^(share on whatsapp|المشاركة عبر واتساب|partager sur whatsapp)$/i.test(title);
  return {
    ok: hasName,
    name: hasName ? title : '',
    description: desc,
    business,
    image: hasName && img.startsWith('https://pps.') ? img : '',
    http: r.status,
    ms: Date.now() - started,
  };
}

const cache = new Map();
const CACHE_MS = 1000 * 60 * 60 * 72;
async function cached(number) {
  const key = normalize(number) || String(number);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit.v, cached: true };
  const v = await lookup(number);
  if (v.ok) cache.set(key, { at: Date.now(), v });
  return v;
}

const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const w = hits.get(ip) || { at: now, n: 0 };
  if (now - w.at > 60000) { w.at = now; w.n = 0; }
  w.n++; hits.set(ip, w);
  return w.n > 90;
}

function send(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type,x-api-key,x-athar-key',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (url.pathname === '/' || url.pathname === '/health') {
    return send(res, 200, { ok: true, app: 'athar-lookup', version: 3, sources: SOURCES.length, list: SOURCES.map(s => s.id) });
  }
  if (url.pathname === '/db/meta') {
    try {
      const d = await loadDb();
      return send(res, 200, { ok: true, count: d.count, with_phone: d.withPhone, hash: d.hash, updated_at: d.updated });
    } catch (e) {
      return send(res, 503, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (url.pathname === '/db') {
    const key = String(req.headers['x-athar-key'] || '');
    if (!DB_KEY || key !== DB_KEY) return send(res, 401, { ok: false, error: 'unauthorized' });
    try {
      const d = await loadDb();
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'access-control-allow-origin': '*',
        'x-db-count': String(d.count),
        'x-db-hash': d.hash,
        'x-db-updated': d.updated,
        'cache-control': 'no-store',
      });
      return res.end(d.body);
    } catch (e) {
      return send(res, 503, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (url.pathname === '/wa') {
    const n = normalize(url.searchParams.get('number') || '');
    if (!n) return send(res, 400, { ok: false, error: 'رقم غير صالح' });
    try {
      return send(res, 200, { ok: true, number: n, wa: await fetchWa(n) });
    } catch (e) {
      return send(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (url.pathname === '/probe') {
    const qq = url.searchParams.get('q') || '';
    if (!qq) return send(res, 400, { ok: false, error: 'q مطلوب' });
    const r = await runSources(qq, variants(normalize(qq) || qq));
    return send(res, 200, { ok: true, q: qq, sources: r.settled.map(s => ({ id: s.id, http: s.http, parsed: s.parsed, kept: s.kept, ms: s.ms, status: s.status })) });
  }
  if (url.pathname === '/lookup') {
    let number = url.searchParams.get('number') || url.searchParams.get('q') || '';
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      try { const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); number = b.number || number; } catch (_) { }
    }
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    if (limited(ip)) return send(res, 429, { ok: false, error: 'too many requests' });
    try { return send(res, 200, await cached(number)); }
    catch (e) { return send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  }
  return send(res, 404, { ok: false, error: 'not found' });
});

if (require.main === module) server.listen(PORT, () => console.log('athar lookup :' + PORT));
/* ---------- keep-alive: السيرفر يضرب نفسه كل ١٠ دقايق عشان Render ما ينامش ---------- */
const SELF_PING_MS = Number(process.env.SELF_PING_MS || 10 * 60 * 1000);
const SELF_URL = process.env.SELF_URL || 'https://athar-lookup.onrender.com/health';
function startSelfPing() {
  if (String(process.env.SELF_PING || '1') === '0') return;
  const tick = async () => {
    const started = Date.now();
    try {
      const r = await fetch(SELF_URL, { headers: { 'user-agent': 'athar-self-ping' } });
      await r.text();
      console.log('self-ping ' + r.status + ' ' + (Date.now() - started) + 'ms');
    } catch (e) {
      console.log('self-ping failed: ' + String((e && e.message) || e));
    }
  };
  setTimeout(tick, 45 * 1000);
  const h = setInterval(tick, SELF_PING_MS);
  if (h.unref) h.unref();
  console.log('self-ping every ' + Math.round(SELF_PING_MS / 60000) + ' min -> ' + SELF_URL);
}

if (require.main === module && process.env.SELF_PING !== '0') { try { startSelfPing(); } catch (_) {} }
module.exports = { lookup };
