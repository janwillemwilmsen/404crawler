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
const tunnel = require('./tunnel');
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

  // Optionally use the Chrome on the user's own computer
  const useTunnel = req.body.useTunnel === 'true';
  if (useTunnel) {
    if (!(startUrls || [url]).some(tunnel.isAllowed)) {
      return res.status(400).json({ error: 'This URL is outside the domains you allowed for your local Chrome' });
    }
    if (!tunnel.acquire()) {
      return res.status(409).json({ error: 'Your local Chrome is not connected, or another crawl is using it' });
    }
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
    useTunnel,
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

  runCrawler(url, crawlId, limit, urlKeyword, !startUrls && isSitemap === 'true', actionsData, headless, settings)
    .catch(console.error)
    .finally(() => { if (useTunnel) tunnel.release(); });

  res.json({ message: 'Crawl started', crawlId });
});

// API: Local Chrome (tunnel)
app.get('/api/tunnel', (req, res) => res.json(tunnel.status()));

app.post('/api/tunnel/script', (req, res) => {
  const local = ['localhost', '127.0.0.1'].includes(req.hostname);
  if (!req.secure && !local) {
    return res.status(400).json({ error: 'Open the crawler over https to use your local Chrome' });
  }
  if (tunnel.status().inUse) {
    return res.status(409).json({ error: 'A crawl is using your local Chrome right now' });
  }
  try {
    const script = tunnel.createScript({
      chromePath: req.body.chromePath,
      domains: req.body.domains,
      baseUrl: `${req.protocol}://${req.get('host')}`,
    });
    res.set('Cache-Control', 'no-store').json({ script });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// API: Saved scripts with steps before the scan
function readScript(body) {
  const name = String(body?.name ?? '').trim();
  const content = String(body?.content ?? '').trim();
  if (!name || name.length > 100) throw new Error('Enter a name (at most 100 characters)');
  let steps;
  try { steps = JSON.parse(content); } catch (e) { /* handled below */ }
  if (!Array.isArray(steps) || !steps.length) throw new Error('The steps are not a valid JSON list');
  return { name, content };
}

// Runs a write and translates errors for the user
function saveScript(res, body, write) {
  let script;
  try {
    script = readScript(body);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  try {
    const id = write(script);
    if (!id) return res.status(404).json({ error: 'This script no longer exists' });
    res.json({ id, ...script });
  } catch (e) {
    if (e.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw e;
    res.status(409).json({ error: `There is already a script named "${script.name}"` });
  }
}

app.get('/api/scripts', (req, res) => {
  res.set('Cache-Control', 'no-store').json(db.prepare('SELECT id, name, content FROM scripts ORDER BY name').all());
});

app.post('/api/scripts', (req, res) => saveScript(res, req.body, ({ name, content }) =>
  Number(db.prepare('INSERT INTO scripts (name, content) VALUES (?, ?)').run(name, content).lastInsertRowid)));

app.put('/api/scripts/:id', (req, res) => saveScript(res, req.body, ({ name, content }) =>
  db.prepare('UPDATE scripts SET name = ?, content = ? WHERE id = ?').run(name, content, req.params.id).changes
    ? Number(req.params.id) : null));

app.delete('/api/scripts/:id', (req, res) => {
  db.prepare('DELETE FROM scripts WHERE id = ?').run(req.params.id);
  res.json({ deleted: true });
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

// API: Pages, resources and approximate size per crawl.
// Separate from /api/crawls, which the status page requests every second.
app.get('/api/crawl-stats', (req, res) => {
  // 12 bytes per row: ids, status code and SQLite's own overhead
  const resources = db.prepare(`
    SELECT crawl_id, COUNT(*) AS resources, COUNT(DISTINCT source_page_url) AS pages,
           SUM(octet_length(url) + octet_length(COALESCE(source_page_url, '')) + octet_length(COALESCE(type, '')) + 12) AS bytes
    FROM resources GROUP BY crawl_id
  `).all();
  const logs = db.prepare(`
    SELECT crawl_id, SUM(octet_length(COALESCE(message, '')) + octet_length(timestamp) + 12) AS bytes
    FROM logs GROUP BY crawl_id
  `).all();

  const stats = {};
  const get = (id) => (stats[id] ??= { pages: 0, resources: 0, bytes: 0 });
  resources.forEach(r => Object.assign(get(r.crawl_id), { pages: r.pages, resources: r.resources, bytes: r.bytes }));
  logs.forEach(l => { get(l.crawl_id).bytes += l.bytes; });
  res.json({
    crawls: stats,
    databaseBytes: db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true }),
  });
});

// API: Delete a crawl with its results and logs
app.delete('/api/crawls/:id', (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid crawl id' });
  const id = BigInt(req.params.id);
  const crawl = db.prepare('SELECT status FROM crawls WHERE id = ?').get(id);
  if (!crawl) return res.status(404).json({ error: 'This crawl no longer exists' });
  if (crawl.status === 'pending') {
    return res.status(409).json({ error: 'This crawl is still running. You can delete it when it has finished.' });
  }

  db.transaction(() => {
    db.prepare('DELETE FROM resources WHERE crawl_id = ?').run(id);
    db.prepare('DELETE FROM logs WHERE crawl_id = ?').run(id);
    db.prepare('DELETE FROM crawls WHERE id = ?').run(id);
  })();

  // Give the disk space back, but not while a crawl is writing results.
  // Without this, SQLite keeps the space and reuses it for later crawls.
  if (!db.prepare("SELECT 1 FROM crawls WHERE status = 'pending'").get()) {
    try {
      db.exec('VACUUM');
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch (e) {
      console.error('Could not shrink the database:', e.message);
    }
  }
  res.json({ deleted: true });
});

// API: Get crawl details (resources)
app.get('/api/crawls/:id', (req, res) => {
  const { id } = req.params;
  const resources = db.prepare('SELECT * FROM resources WHERE crawl_id = ?').all(BigInt(id));
  res.json(resources);
});

const server = app.listen(port, () => {
  console.log(`Server running at http://localhost:${port}/`);
});
tunnel.attach(server);
