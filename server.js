'use strict';
const express = require('express');
const axios   = require('axios');
const cheerio = require('cheerio');
const https   = require('https');
const XLSX    = require('xlsx');

const app  = express();
const PORT = process.env.PORT || 3001;

app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Valor de override manual (en memoria) ─────────────────────────────────────
let manualOverride = null;

// ── Fallback hardcodeado (último valor conocido) ──────────────────────────────
// Actualizar manualmente si la SFC cambia la tasa y el scraping sigue fallando.
const FALLBACK = { year: 2026, month: 5, tbc_ea: 18.78 };

// ── HTTP agent (ignora SSL de la SFC) ─────────────────────────────────────────
const httpsAgent = new https.Agent({ rejectUnauthorized: false });

const HTTP_HEADERS = {
  'User-Agent':      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept':          'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-CO,es;q=0.9,en;q=0.8',
  'Cache-Control':   'no-cache',
};

const MONTH_NAMES = {
  enero:1, febrero:2, marzo:3, abril:4, mayo:5, junio:6,
  julio:7, agosto:8, septiembre:9, octubre:10, noviembre:11, diciembre:12,
};

// ── Endpoints ─────────────────────────────────────────────────────────────────

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), override: !!manualOverride });
});

app.get('/tbc', async (_req, res) => {
  if (manualOverride) {
    return res.json({ ...manualOverride, source: 'manual-override', timestamp: new Date().toISOString() });
  }
  try {
    const data = await scrapeTBC();
    res.json(data);
  } catch (err) {
    console.error('Scraping falló — usando fallback:', err.message);
    res.json({ ...FALLBACK, source: 'fallback-hardcoded', timestamp: new Date().toISOString() });
  }
});

// POST /tbc/manual  { year, month, tbc_ea }  — establece override
app.post('/tbc/manual', (req, res) => {
  const { year, month, tbc_ea } = req.body || {};
  const y = parseInt(year);
  const m = parseInt(month);
  const r = parseFloat(String(tbc_ea).replace(',', '.'));
  if (!y || !m || isNaN(r) || m < 1 || m > 12 || r < 1 || r > 60) {
    return res.status(400).json({ error: 'Parámetros requeridos: year (número), month (1-12), tbc_ea (número entre 1 y 60)' });
  }
  manualOverride = { year: y, month: m, tbc_ea: r };
  console.log('Override manual establecido:', manualOverride);
  res.json({ success: true, data: { ...manualOverride, source: 'manual-override', timestamp: new Date().toISOString() } });
});

// DELETE /tbc/manual — elimina override, vuelve al scraping
app.delete('/tbc/manual', (_req, res) => {
  manualOverride = null;
  res.json({ success: true, message: 'Override eliminado — se usará scraping automático' });
});

// ── Lógica de scraping ────────────────────────────────────────────────────────

async function scrapeTBC() {
  const strategies = [
    { name: 'XLS-SFC',    fn: scrapeXLS  },
    { name: 'HTML-pub',   fn: () => scrapeHTML('https://www.superfinanciera.gov.co/publicacion/60819') },
    { name: 'HTML-jsf',   fn: () => scrapeHTML('https://www.superfinanciera.gov.co/jsp/loader.jsf?lServicio=PublicacionesW&lTipo=publicaciones&lFuncion=loadContenidoPublicacion&id=60819') },
    { name: 'HTML-inicio',fn: () => scrapeHTML('https://www.superfinanciera.gov.co/inicio/60819') },
  ];

  for (const { name, fn } of strategies) {
    try {
      const result = await fn();
      if (result) {
        console.log(`[${name}] TBC obtenida: ${result.tbc_ea}% EA (${result.year}/${result.month})`);
        return { ...result, timestamp: new Date().toISOString() };
      }
      console.warn(`[${name}] Sin datos parseables`);
    } catch (err) {
      console.warn(`[${name}] Error: ${err.message}`);
    }
  }

  throw new Error('Todas las estrategias de scraping fallaron');
}

// ── Estrategia 1: descargar XLS y parsear ─────────────────────────────────────
async function scrapeXLS() {
  const url = 'https://www.superfinanciera.gov.co/descargas?com=institucional&name=pubFile32853&downloadname=tbc.xls';
  const response = await axios.get(url, {
    httpsAgent,
    headers: { ...HTTP_HEADERS, Accept: 'application/vnd.ms-excel,application/octet-stream,*/*' },
    timeout: 25000,
    responseType: 'arraybuffer',
    maxRedirects: 5,
  });

  const contentType = response.headers['content-type'] || '';
  // Si la SFC responde con HTML (p.ej. muro de login), no intentar parsear como Excel
  if (contentType.includes('text/html') && response.data.byteLength < 50000) {
    throw new Error('SFC devolvió HTML en lugar del XLS');
  }

  const wb   = XLSX.read(response.data, { type: 'buffer', cellText: true, cellNF: false });
  const ws   = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });

  const now = new Date();
  let bestYear  = now.getFullYear();
  let bestMonth = now.getMonth() + 1;
  let bestRate  = null;
  let bestScore = 0;

  for (const row of rows) {
    const rowText = row.map(c => String(c || '')).join(' ').toLowerCase();
    if (!rowText.match(/\d/)) continue;

    // Extraer tasa
    const rateMatch = rowText.match(/\b(\d{1,2})[,.](\d{1,4})\b/);
    if (!rateMatch) continue;
    const rate = parseFloat(`${rateMatch[1]}.${rateMatch[2]}`);
    if (rate < 3 || rate > 40) continue;

    // Extraer año
    let year  = now.getFullYear();
    let month = now.getMonth() + 1;
    const yearMatch = rowText.match(/\b(20\d{2})\b/);
    if (yearMatch) year = parseInt(yearMatch[1]);
    for (const [name, num] of Object.entries(MONTH_NAMES)) {
      if (rowText.includes(name)) { month = num; break; }
    }

    const score = year * 100 + month;
    if (score > bestScore) {
      bestScore = score; bestYear = year; bestMonth = month; bestRate = rate;
    }
  }

  if (!bestRate) return null;
  return { year: bestYear, month: bestMonth, tbc_ea: bestRate, source: 'sfc-xls' };
}

// ── Estrategia 2: scraping HTML ───────────────────────────────────────────────
async function scrapeHTML(url) {
  const response = await axios.get(url, {
    httpsAgent,
    headers: HTTP_HEADERS,
    timeout: 20000,
    maxRedirects: 5,
  });

  return parseTBCPage(cheerio.load(response.data));
}

function parseTBCPage($) {
  const now = new Date();
  const candidates = [];

  // Buscar en tablas
  $('table').each((_i, table) => {
    $(table).find('tr').each((_j, row) => {
      const cells = $(row).find('td, th').map((_k, cell) => $(cell).text().trim()).get();
      const rowText = cells.join(' ').toLowerCase();
      if (!rowText.match(/\d/)) return;

      const rateMatch = rowText.match(/\b(\d{1,2})[,.](\d{1,2})\s*%?\s*(?:e\.?a\.?)?/i);
      if (!rateMatch) return;
      const rate = parseFloat(`${rateMatch[1]}.${rateMatch[2]}`);
      if (rate < 3 || rate > 40) return;

      let year  = now.getFullYear();
      let month = now.getMonth() + 1;
      const yearMatch = rowText.match(/\b(20\d{2})\b/);
      if (yearMatch) year = parseInt(yearMatch[1]);
      for (const [name, num] of Object.entries(MONTH_NAMES)) {
        if (rowText.includes(name)) { month = num; break; }
      }
      candidates.push({ year, month, tbc_ea: rate, score: year * 100 + month });
    });
  });

  // Buscar en texto plano si la tabla no dio resultados
  if (candidates.length === 0) {
    const lines = $('body').text().toLowerCase().split(/[\n\r]|\.(?=\s)/);
    for (const line of lines) {
      const rateMatch = line.match(/\b(\d{1,2})[,.](\d{1,2})\s*%?\s*(?:e\.?a\.?)/i);
      if (!rateMatch) continue;
      const rate = parseFloat(`${rateMatch[1]}.${rateMatch[2]}`);
      if (rate < 3 || rate > 40) continue;

      let year  = now.getFullYear();
      let month = now.getMonth() + 1;
      const yearMatch = line.match(/\b(20\d{2})\b/);
      if (yearMatch) year = parseInt(yearMatch[1]);
      for (const [name, num] of Object.entries(MONTH_NAMES)) {
        if (line.includes(name)) { month = num; break; }
      }
      candidates.push({ year, month, tbc_ea: rate, score: year * 100 + month });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  const { year, month, tbc_ea } = candidates[0];
  return { year, month, tbc_ea, source: 'sfc-html' };
}

app.listen(PORT, () => {
  console.log(`Scraper TBC en puerto ${PORT}`);
  console.log(`  GET  /tbc           → TBC actual`);
  console.log(`  POST /tbc/manual    → { year, month, tbc_ea } — override manual`);
  console.log(`  DELETE /tbc/manual  → eliminar override`);
  console.log(`  GET  /health        → estado del servicio`);
});
