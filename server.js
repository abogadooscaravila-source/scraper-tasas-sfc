'use strict';
const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const https = require('https');

const app = express();
const PORT = process.env.PORT || 3001;

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/tbc', async (req, res) => {
  try {
    const data = await scrapeTBC();
    res.json(data);
  } catch (error) {
    console.error('Error scraping TBC:', error.message);
    res.status(500).json({ error: error.message, timestamp: new Date().toISOString() });
  }
});

const MONTH_NAMES = {
  enero: 1, febrero: 2, marzo: 3, abril: 4,
  mayo: 5, junio: 6, julio: 7, agosto: 8,
  septiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};

const SCRAPE_URLS = [
  'https://www.superfinanciera.gov.co/publicacion/60819',
  'https://www.superfinanciera.gov.co/jsp/loader.jsf?lServicio=PublicacionesW&lTipo=publicaciones&lFuncion=loadContenidoPublicacion&id=60819',
  'https://www.superfinanciera.gov.co/inicio/60819',
];

const HTTP_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-CO,es;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
};

async function scrapeTBC() {
  const agent = new https.Agent({ rejectUnauthorized: false });
  let lastError = new Error('No se pudo obtener la TBC de ninguna fuente');

  for (const url of SCRAPE_URLS) {
    try {
      const response = await axios.get(url, {
        httpsAgent: agent,
        headers: HTTP_HEADERS,
        timeout: 20000,
        maxRedirects: 5,
      });

      const result = parseTBCPage(cheerio.load(response.data));
      if (result) {
        console.log(`TBC obtenida: ${result.tbc_ea}% EA (${result.year}/${result.month}) desde ${url}`);
        return result;
      }
    } catch (err) {
      console.warn(`Falló ${url}: ${err.message}`);
      lastError = err;
    }
  }

  throw lastError;
}

function parseTBCPage($) {
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;

  const candidates = [];

  // Strategy 1: look for tables with TBC data
  $('table').each((i, table) => {
    $(table).find('tr').each((j, row) => {
      const cells = [];
      $(row).find('td, th').each((k, cell) => {
        cells.push($(cell).text().trim());
      });

      const rowText = cells.join(' ').toLowerCase();
      if (!rowText.match(/\d/)) return;

      // Match percentage-like values (e.g. "8,18" "8.18" "8,18%" "8.18% E.A.")
      const rateMatch = rowText.match(/\b(\d{1,2})[,.](\d{1,2})\s*%?\s*(?:e\.?a\.?)?/i);
      if (!rateMatch) return;

      const rate = parseFloat(`${rateMatch[1]}.${rateMatch[2]}`);
      if (rate < 3 || rate > 40) return; // sanity bounds for TBC

      let year = currentYear;
      let month = currentMonth;

      const yearMatch = rowText.match(/\b(20\d{2})\b/);
      if (yearMatch) year = parseInt(yearMatch[1]);

      for (const [name, num] of Object.entries(MONTH_NAMES)) {
        if (rowText.includes(name)) { month = num; break; }
      }

      candidates.push({ year, month, tbc_ea: rate, score: year * 100 + month });
    });
  });

  // Strategy 2: scan all text for EA patterns near month names
  if (candidates.length === 0) {
    const bodyText = $('body').text().toLowerCase();
    const lines = bodyText.split(/\n|\r|\.(?=\s)/);

    for (const line of lines) {
      const rateMatch = line.match(/\b(\d{1,2})[,.](\d{1,2})\s*%?\s*(?:e\.?a\.?)/i);
      if (!rateMatch) continue;

      const rate = parseFloat(`${rateMatch[1]}.${rateMatch[2]}`);
      if (rate < 3 || rate > 40) continue;

      let year = currentYear;
      let month = currentMonth;

      const yearMatch = line.match(/\b(20\d{2})\b/);
      if (yearMatch) year = parseInt(yearMatch[1]);

      for (const [name, num] of Object.entries(MONTH_NAMES)) {
        if (line.includes(name)) { month = num; break; }
      }

      candidates.push({ year, month, tbc_ea: rate, score: year * 100 + month });
    }
  }

  if (candidates.length === 0) return null;

  // Return the most recent candidate
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];

  return {
    year: best.year,
    month: best.month,
    tbc_ea: best.tbc_ea,
    timestamp: new Date().toISOString(),
    source: 'superfinanciera.gov.co',
  };
}

app.listen(PORT, () => {
  console.log(`Scraper TBC corriendo en puerto ${PORT}`);
  console.log(`Endpoint: http://localhost:${PORT}/tbc`);
});
