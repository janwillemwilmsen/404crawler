// Lets a crawl use the real Chrome on somebody's own computer.
//
// A PowerShell script on that computer starts Chrome with a separate, empty profile and opens a
// WebSocket to /tunnel. It passes messages between that socket and Chrome's remote debugging (CDP)
// socket. Chrome is not modified or disguised in any way.
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const SESSION_MS = 12 * 60 * 60 * 1000;
const RECONNECT_MS = 60 * 1000;
const MAX_PAYLOAD = 256 * 1024 * 1024;

let session = null; // { codeHash, domains, expiresAt }
let socket = null; // connection from the computer running Chrome
let inUse = false; // one crawl at a time

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();

// "Essent.nl, https://www.energiedirect.nl/" -> ['essent.nl', 'www.energiedirect.nl']
function parseDomains(text) {
    const domains = new Set();
    for (const part of String(text || '').split(/[\s,;]+/).filter(Boolean)) {
        const host = part.toLowerCase().replace(/^https?:\/\//, '').replace(/^\*\./, '').replace(/[/:?#].*$/, '');
        if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) throw new Error(`"${part}" is not a valid domain`);
        domains.add(host);
    }
    if (!domains.size) throw new Error('Enter at least one domain');
    return [...domains];
}

// The domain itself and its subdomains
function isAllowed(url) {
    try {
        const { hostname, protocol } = new URL(url);
        return /^https?:$/.test(protocol) && !!session
            && session.domains.some(d => hostname === d || hostname.endsWith(`.${d}`));
    } catch (e) {
        return false;
    }
}

function status() {
    return {
        connected: !!socket,
        inUse,
        domains: session ? session.domains : [],
    };
}

// Creates a new code (older scripts stop working) and returns the script to run
function createScript({ chromePath, domains, baseUrl }) {
    const parsedDomains = parseDomains(domains);
    const chrome = String(chromePath || '').trim().replace(/^"|"$/g, '');
    if (!chrome || /[\r\n\u0000]/.test(chrome)) throw new Error('Enter the path to chrome.exe');

    const code = crypto.randomBytes(32).toString('hex');
    session = { codeHash: sha256(code), domains: parsedDomains, expiresAt: Date.now() + SESSION_MS };
    if (socket) socket.terminate();

    // PowerShell also treats curly quotes as string delimiters, so all of them are doubled
    const quote = (value) => `'${String(value).replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;
    return SCRIPT
        .replace('__CHROME__', () => quote(chrome))
        .replace('__URL__', () => quote(baseUrl.replace(/^http/, 'ws') + '/tunnel'))
        .replace('__CODE__', () => quote(code));
}

function attach(server) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

    server.on('upgrade', (req, rawSocket, head) => {
        rawSocket.on('error', () => { });
        const valid = req.url === '/tunnel' && session && session.expiresAt > Date.now()
            && crypto.timingSafeEqual(sha256(req.headers['x-tunnel-code'] || ''), session.codeHash);
        if (!valid) {
            rawSocket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
        }
        wss.handleUpgrade(req, rawSocket, head, (ws) => {
            if (socket) socket.terminate();
            socket = ws;
            ws.isAlive = true;
            ws.on('pong', () => { ws.isAlive = true; });
            ws.on('error', () => { });
            ws.on('close', () => { if (socket === ws) socket = null; });
        });
    });

    // Notice a laptop that went to sleep or lost its connection
    setInterval(() => {
        if (!socket) return;
        if (!socket.isAlive) return socket.terminate();
        socket.isAlive = false;
        socket.ping();
    }, 20000).unref();
}

// Reserve the tunnel for one crawl
function acquire() {
    if (inUse || !socket) return false;
    inUse = true;
    return true;
}

function release() {
    inUse = false;
}

// Each connection gets a fresh Chrome debugging socket: after a disconnect the script reconnects by itself
async function connect() {
    const { chromium } = require('playwright');
    const deadline = Date.now() + RECONNECT_MS;
    while (!socket || socket.bridged || socket.readyState !== WebSocket.OPEN) {
        if (Date.now() > deadline) throw new Error('Local Chrome is not connected (is the PowerShell window still open?)');
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    const remote = socket;
    remote.bridged = true;

    // Playwright connects to a one-time local address, which is bridged to the tunnel
    const secretPath = `/${crypto.randomBytes(16).toString('hex')}`;
    const bridge = new WebSocketServer({ host: '127.0.0.1', port: 0, path: secretPath, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
    await new Promise((resolve, reject) => bridge.once('listening', resolve).once('error', reject));
    bridge.once('connection', (local) => {
        bridge.close();
        local.on('message', (data) => remote.readyState === WebSocket.OPEN && remote.send(data.toString()));
        remote.on('message', (data) => local.readyState === WebSocket.OPEN && local.send(data.toString()));
        local.on('error', () => { });
        local.on('close', () => remote.close());
        remote.on('close', () => local.close());
        if (remote.readyState !== WebSocket.OPEN) local.close();
    });

    try {
        return await chromium.connectOverCDP(`ws://127.0.0.1:${bridge.address().port}${secretPath}`, { timeout: 30000 });
    } catch (e) {
        bridge.close();
        remote.close();
        throw new Error(`Could not control the local Chrome: ${e.message}`);
    }
}

// Looks like Playwright's chromium to Crawlee, but uses the tunnel
const launcher = {
    name: () => 'chromium',
    launch: async () => {
        const browser = await connect();
        return new Proxy(browser, {
            get(target, prop) {
                // Crawlee passes launch options and a proxy on the server, which make no sense for a remote Chrome
                if (prop === 'newPage') return async () => {
                    const context = await target.newContext();
                    const page = await context.newPage();
                    page.once('close', () => context.close().catch(() => { }));
                    return page;
                };
                const value = target[prop];
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
    },
};

// Checks URLs from inside Chrome, so they use the same browser and network as the pages.
// Reuses the tab of the crawled page, so call this when the page itself is completely done.
// Calls onResult(url, status, error) for each URL; status is 0 when there was no response.
// `cache` (a Map) remembers statuses during a crawl, so links on every page are checked once.
async function checkUrls(page, urls, cache, onResult) {
    const todo = [];
    for (const url of urls) {
        if (cache.has(url)) onResult(url, cache.get(url));
        else todo.push(url);
    }
    if (!todo.length) return;

    const done = (url, status, error) => {
        if (status) cache.set(url, status);
        onResult(url, status, error);
    };

    // An empty page on the same origin: it has the same cookies, but the security policy (CSP) of the
    // crawled page doesn't block the checks. It is answered here and never requested from the website.
    const helperUrl = new URL('/404crawler-helper', page.url()).href;
    await page.route('**/*', (route) => {
        const request = route.request();
        if (request.url() === helperUrl) {
            return route.fulfill({
                contentType: 'text/html',
                body: '<title>404 Crawler</title><link rel="icon" href="data:,"><p>404 Crawler is checking the links of the previous page.</p>',
            });
        }
        // Links that have to be opened as a page: skip their images, scripts and so on
        return request.isNavigationRequest() ? route.continue() : route.abort();
    });
    await page.goto(helperUrl);

    const cdp = await page.context().newCDPSession(page);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const openAsPage = [];
    for (const url of todo) {
        let timer;
        const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 20000); });
        const request = cdp.send('Network.loadNetworkResource', {
            frameId: frameTree.frame.id,
            url,
            options: { disableCache: false, includeCredentials: true },
        });
        request.catch(() => { });
        try {
            const { resource } = await Promise.race([request, timeout]);
            if (resource.stream) cdp.send('IO.close', { handle: resource.stream }).catch(() => { });
            if (resource.httpStatusCode) done(url, resource.httpStatusCode);
            else if (resource.netErrorName === 'net::ERR_BLOCKED_BY_RESPONSE') openAsPage.push(url);
            else done(url, 0, resource.netErrorName || 'no response');
        } catch (e) {
            done(url, 0, e.message);
        } finally {
            clearTimeout(timer);
        }
    }

    // Some pages (often login pages) refuse background requests, so open those in this same tab
    for (const url of openAsPage) {
        try {
            const response = await page.goto(url, { waitUntil: 'commit', timeout: 20000 });
            done(url, response ? response.status() : 0, response ? undefined : 'no response');
        } catch (e) {
            done(url, 0, e.message.split('\n')[0]);
        }
    }
}

// Windows PowerShell 5.1, no extra software. Wrapped in one block so it can be pasted in a window.
const SCRIPT = String.raw`& {
  # 404 Crawler: lets the crawler use Chrome on this computer. Close that Chrome window or press Ctrl+C to stop.
  $chrome = __CHROME__
  $server = __URL__
  $code = __CODE__

  $ErrorActionPreference = 'Stop'
  if (-not (Test-Path -LiteralPath $chrome -PathType Leaf)) { Write-Host "Chrome not found: $chrome" -ForegroundColor Red; return }
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $none = [Threading.CancellationToken]::None

  # Remove profiles left behind when this window was closed during a scan (skips profiles still in use)
  Get-ChildItem -LiteralPath $env:LOCALAPPDATA -Directory -Filter '404crawler-chrome-*' | ForEach-Object {
    $lock = Join-Path $_.FullName 'lockfile'
    try { if (Test-Path -LiteralPath $lock) { Remove-Item -LiteralPath $lock -Force }; Remove-Item -LiteralPath $_.FullName -Recurse -Force } catch { }
  }

  # Separate, empty profile: your own tabs, logins and history are not used
  $profileDir = Join-Path $env:LOCALAPPDATA ('404crawler-chrome-' + [guid]::NewGuid().ToString('N'))
  $null = New-Item -ItemType Directory -Path $profileDir
  $proc = $null

  function Connect-Socket($ws, $uri) {
    $task = $ws.ConnectAsync([Uri]$uri, $none)
    $until = (Get-Date).AddSeconds(20)
    while (-not $task.IsCompleted) {
      if ((Get-Date) -gt $until) { throw 'Connection timed out' }
      Start-Sleep -Milliseconds 50
    }
    $null = $task.GetAwaiter().GetResult()
  }

  try {
    $proc = Start-Process -FilePath $chrome -PassThru -ArgumentList @('--remote-debugging-port=0', ('--user-data-dir="' + $profileDir + '"'), '--no-first-run', '--no-default-browser-check', 'about:blank')
    $portFile = Join-Path $profileDir 'DevToolsActivePort'
    $until = (Get-Date).AddSeconds(30)
    while (-not (Test-Path -LiteralPath $portFile)) {
      if ($proc.HasExited -or (Get-Date) -gt $until) { throw 'Chrome does not allow remote debugging (it may be blocked by company policy).' }
      Start-Sleep -Milliseconds 200
    }
    Start-Sleep -Milliseconds 300
    $lines = @(Get-Content -LiteralPath $portFile)
    $chromeUrl = 'ws://127.0.0.1:' + $lines[0] + $lines[1]
    $announced = $false

    while (-not $proc.HasExited) {
      $a = New-Object Net.WebSockets.ClientWebSocket
      $b = New-Object Net.WebSockets.ClientWebSocket
      try {
        $a.Options.Proxy = $null
        Connect-Socket $a $chromeUrl
        $b.Options.SetRequestHeader('X-Tunnel-Code', $code)
        if ($b.Options.Proxy) { $b.Options.Proxy.Credentials = [Net.CredentialCache]::DefaultNetworkCredentials }
        Connect-Socket $b $server
        if (-not $announced) { Write-Host 'Connected. Keep this window and Chrome open while you scan. To stop: close that Chrome window.' -ForegroundColor Green; $announced = $true }

        $bufA = New-Object byte[] 65536
        $bufB = New-Object byte[] 65536
        $segA = New-Object 'ArraySegment[byte]' -ArgumentList @(,$bufA)
        $segB = New-Object 'ArraySegment[byte]' -ArgumentList @(,$bufB)
        $tasks = [Threading.Tasks.Task[]]@($a.ReceiveAsync($segA, $none), $b.ReceiveAsync($segB, $none))
        while ($true) {
          # Short waits, so Ctrl+C keeps working
          $i = [Threading.Tasks.Task]::WaitAny($tasks, 500)
          if ($i -lt 0) { if ($proc.HasExited) { break } else { continue } }
          $r = $tasks[$i].GetAwaiter().GetResult()
          if ($r.MessageType -eq 'Close') { break }
          if ($i -eq 0) {
            $null = $b.SendAsync([ArraySegment[byte]]::new($bufA, 0, $r.Count), $r.MessageType, $r.EndOfMessage, $none).GetAwaiter().GetResult()
            $tasks[0] = $a.ReceiveAsync($segA, $none)
          } else {
            $null = $a.SendAsync([ArraySegment[byte]]::new($bufB, 0, $r.Count), $r.MessageType, $r.EndOfMessage, $none).GetAwaiter().GetResult()
            $tasks[1] = $b.ReceiveAsync($segB, $none)
          }
        }
      } catch {
        $message = $_.Exception.ToString()
        if ($message -match '\(401\)|''401''') { throw 'The server refused the code. Create a new script in the crawler.' }
        if (-not $proc.HasExited) { Write-Host ('Connection lost, trying again: ' + $_.Exception.GetBaseException().Message) -ForegroundColor Yellow; $announced = $false; Start-Sleep -Seconds 3 }
      } finally {
        $a.Dispose()
        $b.Dispose()
      }
      Start-Sleep -Milliseconds 200
    }
  } catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
  } finally {
    if ($proc -and -not $proc.HasExited) { if ($proc.CloseMainWindow()) { $null = $proc.WaitForExit(5000) } }
    if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    for ($n = 0; $n -lt 10 -and (Test-Path -LiteralPath $profileDir); $n++) {
      # Only Chrome processes that use this temporary profile, never your own Chrome
      Get-CimInstance Win32_Process -Filter "name='chrome.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($profileDir) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Milliseconds 500
      Remove-Item -LiteralPath $profileDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Host 'Stopped.'
  }
}
`;

module.exports = { attach, status, createScript, isAllowed, acquire, release, launcher, checkUrls };
