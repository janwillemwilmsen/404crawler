const express = require('express');
const crypto = require('crypto');

const COOKIE = 'crawler_session';
const SESSION_MS = 30 * 24 * 60 * 60 * 1000; // stay logged in for 30 days
const MAX_ATTEMPTS = 10; // wrong passphrases per IP...
const WINDOW_MS = 15 * 60 * 1000; // ...per 15 minutes

const sha256 = (value) => crypto.createHash('sha256').update(value).digest();

function loginPage(error = '') {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>404 Crawler - Log in</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: Arial, sans-serif; background: #f0f2f5; padding: 15vh 20px 0; margin: 0; }
    form { max-width: 360px; margin: 0 auto; background: white; padding: 2rem; border-radius: 8px; box-shadow: 0 2px 4px rgba(0, 0, 0, 0.1); }
    h1 { color: #333; font-size: 1.5rem; margin: 0 0 1.25rem; }
    label { display: block; margin-bottom: 6px; color: #555; }
    input { width: 100%; padding: 10px; border: 1px solid #ccc; border-radius: 4px; font-size: 1rem; }
    button { width: 100%; margin-top: 12px; padding: 10px; background: #007bff; color: white; border: none; border-radius: 4px; font-size: 1rem; cursor: pointer; }
    button:hover { background: #0056b3; }
    .error { color: #c00; margin: 12px 0 0; }
  </style>
</head>
<body>
  <form method="post" action="/login">
    <h1>404 Crawler</h1>
    <label for="passphrase">Passphrase</label>
    <input type="password" id="passphrase" name="passphrase" autocomplete="current-password" required autofocus>
    <button type="submit">Log in</button>
    ${error ? `<p class="error" role="alert">${error}</p>` : ''}
  </form>
</body>
</html>`;
}

// Protects every route registered after this call with the passphrase from APP_PASSPHRASE
function setupAuth(app) {
  const passphrase = process.env.APP_PASSPHRASE;

  if (!passphrase) {
    // Never run unprotected on a server because of a forgotten setting
    if (process.env.NODE_ENV === 'production') {
      console.error('APP_PASSPHRASE is not set. Set it in the environment before starting the app.');
      process.exit(1);
    }
    console.warn('WARNING: APP_PASSPHRASE is not set, the app is open to everyone who can reach it.');
    return;
  }

  // Sessions are signed with a key derived from the passphrase: they survive a restart,
  // and changing the passphrase logs everybody out.
  const key = crypto.scryptSync(passphrase, '404crawler-session', 32);
  const sign = (expires) => crypto.createHmac('sha256', key).update(String(expires)).digest('hex');

  const isLoggedIn = (req) => {
    const cookie = (req.headers.cookie || '').split(';').map(c => c.trim()).find(c => c.startsWith(`${COOKIE}=`));
    if (!cookie) return false;
    const [expires, signature = ''] = cookie.slice(COOKIE.length + 1).split('.');
    return crypto.timingSafeEqual(sha256(signature), sha256(sign(expires))) && Number(expires) > Date.now();
  };

  const attempts = new Map(); // ip -> { count, resetAt }

  app.get('/login', (req, res) => {
    if (isLoggedIn(req)) return res.redirect('/');
    res.set('Cache-Control', 'no-store').send(loginPage());
  });

  app.post('/login', express.urlencoded({ extended: false, limit: '10kb' }), (req, res) => {
    const now = Date.now();
    for (const [ip, a] of attempts) if (a.resetAt <= now) attempts.delete(ip);

    const attempt = attempts.get(req.ip) || { count: 0, resetAt: now + WINDOW_MS };
    if (attempt.count >= MAX_ATTEMPTS) {
      return res.status(429).send(loginPage('Too many attempts. Try again in 15 minutes.'));
    }

    const given = String(req.body?.passphrase ?? '');
    if (!crypto.timingSafeEqual(sha256(given), sha256(passphrase))) {
      attempt.count++;
      attempts.set(req.ip, attempt);
      return res.status(401).send(loginPage('Wrong passphrase.'));
    }

    attempts.delete(req.ip);
    const expires = now + SESSION_MS;
    res.cookie(COOKIE, `${expires}.${sign(expires)}`, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      maxAge: SESSION_MS,
    });
    res.redirect('/');
  });

  app.use((req, res, next) => {
    if (isLoggedIn(req)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Not logged in' });
    res.redirect('/login');
  });
}

module.exports = { setupAuth };
