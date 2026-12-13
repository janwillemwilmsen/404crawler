const express = require('express');
const path = require('path');
const multer = require('multer');
const fs = require('fs');

// Load .env if present (must happen before the database is opened).
// Variables that are already set, e.g. by Coolify, take precedence.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const { setupAuth } = require('./auth');
const { init, db } = require('./database');
const { runCrawler, getCrawlProgress } = require('./crawler');

const app = express();
const port = process.env.PORT || 3000;

// Initialize DB
init();

// Behind a reverse proxy (Coolify/Traefik): use the real client IP and https status
app.set('trust proxy', 1);

// Everything below requires the passphrase from APP_PASSPHRASE
setupAuth(app);

app.use(express.json());
// Serve static files from the 'public' directory
app.use(express.static(path.join(__dirname, 'public')));

// API: Start a crawl
// URL list files are kept in memory (no temp files), max 5 MB
const urlListUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// Extract unique http(s) URLs from text (one per line, but CSV or other text works too)
function parseUrlList(text) {
  const matches = text.match(/https?:\/\/[^\s"'<>,;]+/gi) || [];
  const urls = new Set();
  for (const m of matches) {
    try {
      urls.add(new URL(m).href);
    } catch (e) {
      // not a valid URL, skip
    }
  }
  return [...urls];
}

app.post('/api/crawl', urlListUpload.single('urlFile'), (req, res) => {
  const { maxPages, urlKeyword, isSitemap } = req.body;
  let url = req.body.url;

  // Optional uploaded URL list
  let startUrls = null;
  if (req.file) {
    startUrls = parseUrlList(req.file.buffer.toString('utf8'));
    if (startUrls.length === 0) {
      return res.status(400).json({ error: 'No valid http(s) URLs found in the uploaded file' });
    }
    // The first URL is used for pre-crawl actions
    url = startUrls[0];
  }

  if (!url) {
    return res.status(400).json({ error: 'URL or URL list file is required' });
  }

  const label = startUrls
    ? `URL list: ${req.file.originalname} (${startUrls.length} URLs)`
    : url;

  // Create pending entry immediately to return ID
  const insert = db.prepare('INSERT INTO crawls (root_url) VALUES (?)');
  const info = insert.run(label);
  const crawlId = info.lastInsertRowid;

  // Run asynchronously
  // Empty / 0 = no limit
  const parsedLimit = parseInt(maxPages);
  const limit = parsedLimit > 0 ? parsedLimit : null;

  // Optional Crawlee settings
  const num = (v) => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const settings = {
    maxConcurrency: num(req.body.maxConcurrency),
    maxRequestsPerMinute: num(req.body.maxRequestsPerMinute),
    sameDomainDelaySecs: num(req.body.sameDomainDelaySecs),
    navigationTimeoutSecs: num(req.body.navigationTimeoutSecs),
    requestHandlerTimeoutSecs: num(req.body.requestHandlerTimeoutSecs),
    maxRequestRetries: num(req.body.maxRequestRetries),
    startUrls,
    followLinks: req.body.followLinks === 'true',
  };
  let actionsData = null;
  if (req.body.actions) {
    try {
      actionsData = JSON.parse(req.body.actions);
    } catch (e) {
      console.error("Failed to parse actions JSON:", e);
    }
  }

  // Default headless to true (string 'true' or undefined -> true, string 'false' -> false)
  const headless = req.body.headless !== 'false';

  runCrawler(url, crawlId, limit, urlKeyword, !startUrls && isSitemap === 'true', actionsData, headless, settings).catch(console.error);

  res.json({ message: 'Crawl started', crawlId });
});

// API: Get logs for a crawl
app.get('/api/crawls/:id/logs', (req, res) => {
  const { id } = req.params;
  const logs = db.prepare('SELECT * FROM logs WHERE crawl_id = ? ORDER BY id ASC').all(BigInt(id));
  res.json(logs);
});

// API: Live progress of a crawl (queue size, pages done, resource counts)
app.get('/api/crawls/:id/progress', async (req, res) => {
  const { id } = req.params;
  try {
    const live = await getCrawlProgress(id);
    const counts = db.prepare(`
      SELECT COUNT(*) AS resources,
             SUM(CASE WHEN status_code = 0 OR status_code >= 400 THEN 1 ELSE 0 END) AS errors
      FROM resources WHERE crawl_id = ?
    `).get(BigInt(id));
    res.json({
      ...(live || { running: false }),
      resourcesChecked: counts.resources || 0,
      errors: counts.errors || 0,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// API: Get crawl history
app.get('/api/crawls', (req, res) => {
  const crawls = db.prepare('SELECT * FROM crawls ORDER BY id DESC').all();
  res.json(crawls);
});

// API: Get crawl details (resources)
app.get('/api/crawls/:id', (req, res) => {
  const { id } = req.params;
  const resources = db.prepare('SELECT * FROM resources WHERE crawl_id = ?').all(BigInt(id));
  res.json(resources);
});

app.listen(port, () => {
  console.log(`Server running at http://localhost:${port}/`);
});
