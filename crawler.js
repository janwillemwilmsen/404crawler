const { PlaywrightCrawler, Sitemap, RequestQueue, Request } = require('crawlee');
const { db } = require('./database');
const tunnel = require('./tunnel');
const fs = require('fs');
const path = require('path');

// Crawls running in this process, keyed by crawl id
const activeCrawls = new Map();

async function getCrawlProgress(crawlId) {
    const progress = activeCrawls.get(String(crawlId));
    if (!progress) return null;
    const info = (await progress.requestQueue.getInfo()) || {};
    return {
        running: true,
        startedAt: progress.startedAt,
        maxPages: progress.maxPages,
        currentUrl: progress.currentUrl,
        failedPages: progress.failedPages,
        handled: info.handledRequestCount ?? 0,
        pending: info.pendingRequestCount ?? 0,
        total: info.totalRequestCount ?? 0,
    };
}

async function runCrawler(startUrl, crawlIdOverride = null, maxRequests = null, urlKeyword = null, isSitemap = false, actionsData = null, headless = true, settings = {}) {
    // A visible browser needs a screen: on Linux servers/containers without a display, force headless
    if (!headless && process.platform === 'linux' && !process.env.DISPLAY) {
        headless = true;
        console.log('No display available, running headless.');
    }
    const limitLabel = maxRequests ? maxRequests : 'unlimited';
    // URL list mode: start from a list of URLs instead of one start URL
    const startUrls = Array.isArray(settings.startUrls) ? settings.startUrls : null;
    const followLinks = startUrls ? settings.followLinks === true : true;
    console.log(`Starting crawl for ${startUrl} with limit ${limitLabel}, keyword '${urlKeyword}', isSitemap: ${isSitemap}, headless: ${headless}`);

    let crawlId = crawlIdOverride;
    if (!crawlId) {
        // Create a new crawl entry if not provided
        const insertCrawl = db.prepare('INSERT INTO crawls (root_url) VALUES (?)');
        const info = insertCrawl.run(startUrl);
        crawlId = info.lastInsertRowid;
    }

    // Log helper
    const logToDb = (msg) => {
        try {
            db.prepare('INSERT INTO logs (crawl_id, message) VALUES (?, ?)').run(BigInt(crawlId), msg);
        } catch (e) {
            console.error('Failed to log to DB:', e);
        }
    };

    logToDb(`Starting crawl for ${startUrl} (Max pages: ${limitLabel}, Filter: ${urlKeyword || 'None'}, Sitemap: ${isSitemap}, Headless: ${headless})`);

    // Prepare statement for inserting resources
    const insertResource = db.prepare(`
        INSERT INTO resources (crawl_id, url, type, status_code, source_page_url)
        VALUES (?, ?, ?, ?, ?)
    `);

    // Run pre-crawl actions if provided
    let storageState = null;
    if (actionsData && Array.isArray(actionsData) && actionsData.length > 0) {
        logToDb('Running pre-crawl actions...');
        try {
            storageState = await runPreCrawlActions(startUrl, actionsData, crawlId, logToDb, headless, settings.useTunnel);
            logToDb('Pre-crawl actions completed successfully.');
        } catch (e) {
            console.error('Pre-crawl actions failed:', e);
            logToDb(`Pre-crawl actions failed: ${e.message}`);
        }
    }

    // Crawlee tuning options (only set the ones that were provided)
    const crawlerOptions = {};
    if (maxRequests) crawlerOptions.maxRequestsPerCrawl = maxRequests;
    if (settings.maxConcurrency) crawlerOptions.maxConcurrency = Math.max(1, Math.floor(settings.maxConcurrency));
    if (settings.maxRequestsPerMinute) crawlerOptions.maxRequestsPerMinute = Math.max(1, Math.floor(settings.maxRequestsPerMinute));
    if (settings.navigationTimeoutSecs) crawlerOptions.navigationTimeoutSecs = settings.navigationTimeoutSecs;
    if (settings.requestHandlerTimeoutSecs) crawlerOptions.requestHandlerTimeoutSecs = settings.requestHandlerTimeoutSecs;
    if (settings.maxRequestRetries !== undefined) crawlerOptions.maxRequestRetries = Math.floor(settings.maxRequestRetries);
    // Every link check goes through the tunnel, which takes longer
    if (settings.useTunnel && !crawlerOptions.requestHandlerTimeoutSecs) crawlerOptions.requestHandlerTimeoutSecs = 300;
    if (Object.keys(crawlerOptions).length > 0) {
        logToDb(`Crawler settings: ${JSON.stringify(crawlerOptions)}`);
    }

    // Delay between page visits. We do this ourselves instead of using Crawlee's
    // `sameDomainDelaySecs`, which leaves requests locked in the queue and makes the crawl hang.
    // Each page gets a time slot at least `delayMs` after the previous one (also with concurrency > 1).
    const delayMs = Math.max(0, (settings.sameDomainDelaySecs || 0) * 1000);
    let nextSlot = 0;
    const waitForTurn = async () => {
        if (!delayMs) return;
        const now = Date.now();
        const slot = Math.max(now, nextSlot);
        nextSlot = slot + delayMs;
        if (slot > now) await new Promise(resolve => setTimeout(resolve, slot - now));
    };
    if (delayMs) logToDb(`Delay between page visits: ${delayMs / 1000}s`);

    // Each crawl gets its own request queue, so leftovers from earlier crawls
    // (handled or locked requests) don't block or skip URLs in this one.
    const requestQueue = await RequestQueue.open(`crawl-${crawlId}`);

    // Crawlee applies the max pages limit before it drops links that are already queued, so every
    // repeated link (menu, logo) would use up a page. We skip known links ourselves first.
    const queuedKeys = new Set();
    const urlKey = (url) => Request.computeUniqueKey({ url });
    const runFrom = (urls) => {
        if (settings.useTunnel) {
            const allowed = urls.filter(tunnel.isAllowed);
            if (allowed.length < urls.length) logToDb(`Skipped ${urls.length - allowed.length} URLs outside the domains allowed for the local Chrome.`);
            urls = allowed;
        }
        urls.forEach(url => queuedKeys.add(urlKey(url)));
        return crawler.run(urls);
    };
    // One page at a time, so parallel pages don't claim the same links or remaining pages
    let enqueueChain = Promise.resolve();
    const enqueueNewLinks = (enqueueLinks, options) => {
        const result = enqueueChain.then(async () => {
            const onThisPage = new Set();
            const info = await enqueueLinks({
                ...options,
                transformRequestFunction: (req) => {
                    const key = urlKey(req.url);
                    if (queuedKeys.has(key) || onThisPage.has(key)) return false;
                    onThisPage.add(key);
                    return req;
                },
            });
            info.processedRequests.forEach(req => queuedKeys.add(req.uniqueKey));
            return info;
        });
        enqueueChain = result.catch(() => { });
        return result;
    };

    const checkedUrls = new Map(); // link statuses, used with a local Chrome

    // Live progress, read by GET /api/crawls/:id/progress
    const progress = {
        requestQueue,
        startedAt: Date.now(),
        maxPages: maxRequests || null,
        currentUrl: null,
        failedPages: 0,
    };
    activeCrawls.set(String(crawlId), progress);

    const crawler = new PlaywrightCrawler({
        ...crawlerOptions,
        requestQueue,
        ...(settings.useTunnel ? {
            // The Chrome on the user's own computer, as it is: no generated fingerprint
            launchContext: { launcher: tunnel.launcher, useIncognitoPages: true },
            browserPoolOptions: {
                useFingerprints: false,
                // There is only one Chrome: never start a second one next to it
                maxOpenPagesPerBrowser: 1000,
                retireBrowserAfterPageCount: 1000000,
                closeInactiveBrowserAfterSecs: 3600,
                operationTimeoutSecs: 90,
            },
        } : {
            launchContext: {
                launchOptions: {
                    headless: headless
                }
            },
        }),
        preNavigationHooks: [
            async () => {
                await waitForTurn();
            },
            async ({ page }) => {
                const context = page.context();
                logToDb('Executing preNavigationHooks...');
                if (storageState) {
                    logToDb('Restoring storage state...');
                    // Restore cookies
                    if (storageState.cookies && storageState.cookies.length > 0) {
                        try {
                            await context.addCookies(storageState.cookies);
                            logToDb(`Restored ${storageState.cookies.length} cookies.`);
                        } catch (e) {
                            console.error('Failed to restore cookies:', e);
                            logToDb(`Failed to restore cookies: ${e.message}`);
                        }
                    }

                    // Restore localStorage
                    if (storageState.origins && storageState.origins.length > 0) {
                        await page.addInitScript((origins) => {
                            try {
                                const currentOrigin = window.location.origin;
                                const state = origins.find(o => o.origin === currentOrigin || currentOrigin.includes(o.origin) || o.origin.includes(currentOrigin));
                                if (state && state.localStorage) {
                                    for (const item of state.localStorage) {
                                        window.localStorage.setItem(item.name, item.value);
                                    }
                                }
                            } catch (e) { }
                        }, storageState.origins);
                        logToDb('Restored localStorage.');
                    }

                    // Restore sessionStorage
                    if (storageState.sessionStorage && Object.keys(storageState.sessionStorage).length > 0) {
                        try {
                            await page.addInitScript((data) => {
                                for (const [key, value] of Object.entries(data)) {
                                    window.sessionStorage.setItem(key, value);
                                }
                            }, storageState.sessionStorage);
                            logToDb('Restored sessionStorage.');
                        } catch (e) {
                            console.error('Failed to restore sessionStorage:', e);
                        }
                    }
                }
            }
        ],
        requestHandler: async ({ page, request, log, enqueueLinks }) => {
            const currentUrl = request.url;
            progress.currentUrl = currentUrl;
            log.info(`Processing ${currentUrl}`);
            logToDb(`Processing ${currentUrl}`);

            const capturedUrls = new Set();
            let recording = true; // off once the tab is reused for checking links

            // Listen for responses to capture external resources
            page.on('response', async (response) => {
                if (!recording) return;
                const url = response.url();
                capturedUrls.add(url);
                const status = response.status();
                const type = response.request().resourceType();

                try {
                    insertResource.run(BigInt(crawlId), url, type, status, currentUrl);
                } catch (err) {
                    log.error(`Failed to save resource ${url}: ${err.message}`);
                }
            });

            page.on('requestfailed', async (request) => {
                if (!recording) return;
                const url = request.url();
                capturedUrls.add(url);
                const failure = request.failure();
                const type = request.resourceType();

                // We map failed requests to status 0
                try {
                    insertResource.run(BigInt(crawlId), url, type, 0, currentUrl);
                    logToDb(`Resource failed: ${url} (${failure ? failure.errorText : 'unknown'})`);
                } catch (err) {
                    // ignore
                }
            });

            // Scroll to bottom to trigger lazy loading of images/resources
            await page.evaluate(async () => {
                await new Promise((resolve) => {
                    let totalHeight = 0;
                    const distance = 100;
                    const timer = setInterval(() => {
                        const scrollHeight = document.body.scrollHeight;
                        window.scrollBy(0, distance);
                        totalHeight += distance;
                        if (totalHeight >= scrollHeight) {
                            clearInterval(timer);
                            resolve();
                        }
                    }, 100);
                });
            });

            // Wait for network idle after scrolling
            await page.waitForLoadState('networkidle');

            // Find and enqueue links for crawling (same domain)
            // (skipped for a URL list unless "follow links" is on)
            if (followLinks) {
                const enqueueOptions = {
                    strategy: 'same-hostname',
                };

                if (urlKeyword) {
                    enqueueOptions.regexps = [new RegExp(urlKeyword, 'i')];
                    logToDb(`Filtering links by keyword: ${urlKeyword}`);
                }

                const info = await enqueueNewLinks(enqueueLinks, enqueueOptions);

                if (info.processedRequests.length > 0) {
                    logToDb(`Found ${info.processedRequests.length} new pages to crawl.`);
                }
            }

            // Manually check ALL resources (links, images, media, scripts) to ensure coverage
            const allResources = await page.evaluate(() => {
                const resources = [];
                const add = (selector, type, attr) => {
                    document.querySelectorAll(selector).forEach(el => {
                        if (el[attr]) resources.push({ url: el[attr], type });
                    });
                };
                add('a[href]', 'link', 'href');
                add('img[src]', 'image', 'src');
                add('video[src], audio[src], source[src]', 'media', 'src');
                add('script[src]', 'script', 'src');
                add('link[rel="stylesheet"]', 'stylesheet', 'href');
                add('object[data]', 'object', 'data');
                add('embed[src]', 'media', 'src');
                return resources;
            });

            // Deduplicate
            const uniqueResources = [];
            const seen = new Set();
            for (const r of allResources) {
                if (!seen.has(r.url)) {
                    seen.add(r.url);
                    uniqueResources.push(r);
                }
            }

            logToDb(`Checking status of ${uniqueResources.length} resources found on page...`);

            // With a local Chrome the checks run in Chrome too, instead of on this server
            if (settings.useTunnel) {
                recording = false;
                const types = new Map(uniqueResources
                    .filter(r => r.url.startsWith('http') && !capturedUrls.has(r.url))
                    .map(r => [r.url, r.type]));
                await tunnel.checkUrls(page, [...types.keys()], checkedUrls, (url, status, error) => {
                    insertResource.run(BigInt(crawlId), url, types.get(url), status, currentUrl);
                    if (error) logToDb(`Resource failed: ${url} (${error})`);
                });
                return;
            }

            for (const resource of uniqueResources) {
                if (!resource.url.startsWith('http')) continue;
                if (capturedUrls.has(resource.url)) continue; // Skip if already captured

                try {
                    // Use Playwright's API context
                    const response = await page.request.fetch(resource.url, { method: 'HEAD' });
                    let status = response.status();

                    if (status >= 400) {
                        const getResponse = await page.request.fetch(resource.url, { method: 'GET' });
                        status = getResponse.status();
                    }

                    insertResource.run(BigInt(crawlId), resource.url, resource.type, status, currentUrl);
                } catch (e) {
                    insertResource.run(BigInt(crawlId), resource.url, resource.type, 0, currentUrl);
                }
            }
        },
        failedRequestHandler: async ({ request, log }) => {
            log.error(`Request ${request.url} failed.`);
            logToDb(`Failed to process ${request.url}`);
            progress.failedPages++;
            try {
                insertResource.run(BigInt(crawlId), request.url, 'document', 0, request.url);
            } catch (err) {
                // ignore
            }
        },
    });

    try {
        if (startUrls && startUrls.length > 0) {
            let initialUrls = startUrls;
            if (urlKeyword) {
                const regex = new RegExp(urlKeyword, 'i');
                initialUrls = startUrls.filter(u => regex.test(u));
                logToDb(`Filtered URL list to ${initialUrls.length} URLs matching '${urlKeyword}'`);
            }
            logToDb(`Crawling ${initialUrls.length} URLs from uploaded list (follow links: ${followLinks ? 'yes' : 'no'})`);
            await runFrom(initialUrls);
        } else if (isSitemap) {
            logToDb(`Loading sitemap from ${startUrl}...`);
            const { urls } = await Sitemap.load(startUrl);
            logToDb(`Found ${urls.length} URLs in sitemap.`);

            // Filter by keyword if provided
            let initialUrls = urls;
            if (urlKeyword) {
                const regex = new RegExp(urlKeyword, 'i');
                initialUrls = urls.filter(u => regex.test(u));
                logToDb(`Filtered to ${initialUrls.length} URLs matching '${urlKeyword}'`);
            }

            await runFrom(initialUrls);
        } else {
            await runFrom([startUrl]);
        }

        db.prepare('UPDATE crawls SET status = ? WHERE id = ?').run('completed', BigInt(crawlId));
        console.log(`Crawl ${crawlId} completed.`);
        logToDb(`Crawl completed.`);
    } catch (error) {
        console.error('Crawl failed:', error);
        db.prepare('UPDATE crawls SET status = ? WHERE id = ?').run('failed', BigInt(crawlId));
        logToDb(`Crawl failed: ${error.message}`);
    } finally {
        activeCrawls.delete(String(crawlId));
        // Remove this crawl's queue from disk; results are stored in the database
        try {
            await requestQueue.drop();
        } catch (e) {
            console.error('Failed to drop request queue:', e);
        }
    }
}

async function runPreCrawlActions(startUrl, actions, crawlId, logToDb, headless = true, useTunnel = false) {
    const { chromium } = require('playwright');
    if (useTunnel) {
        const blocked = [startUrl, ...actions.filter(a => a.type === 'navigate').map(a => a.url)].find(u => !tunnel.isAllowed(u));
        if (blocked) throw new Error(`${blocked} is outside the domains allowed for the local Chrome`);
    }
    const browser = useTunnel ? await tunnel.launcher.launch() : await chromium.launch({ headless });
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
        logToDb('Navigating to start URL for actions: ' + startUrl);
        // Only navigate if the first action is NOT a navigation, or just navigate to ensure context?
        // Let's assume user starts with navigation OR we are on the page.
        // Safer to goto startUrl initially, the actions can navigate away.
        await page.goto(startUrl, { timeout: 60000 });

        await executeActions(page, actions, logToDb);

        // Save state
        const state = await context.storageState();
        try {
            const sessionStorage = await page.evaluate(() => JSON.stringify(window.sessionStorage));
            state.sessionStorage = JSON.parse(sessionStorage);
        } catch (e) {
            console.error('Failed to capture sessionStorage:', e);
        }
        await browser.close();
        return state;
    } catch (e) {
        await browser.close();
        throw e;
    }
}

const executeActions = async (page, command, logToDb) => {
    const executedActions = new Set();

    for (const action of command) {
        try {
            if (logToDb) logToDb(`Executing action: ${action.type}`);
            // Skip if the URL does not match or the action was already executed
            if (
                action.onlyUrl &&
                (!page.url().startsWith(action.onlyUrl) || executedActions.has(action.onlyUrl))
            ) {
                console.log(`Skipping action for URL: ${page.url()}, as it does not match or was already executed.`);
                continue;
            }

            // Mark action as executed
            if (action.onlyUrl) executedActions.add(action.onlyUrl);

            switch (action.type) {
                case 'navigate': // Navigate to a URL
                    await page.goto(action.url);
                    break;

                case 'fill': // Fill an input field
                    await page.fill(action.selector, action.value);
                    break;

                case 'click': // Click an element
                    if (action.role) {
                        let locator = page.getByRole(action.role, action.options);
                        if (action.nth !== undefined) locator = locator.nth(action.nth);
                        await locator.click();
                    } else if (action.text) {
                        let locator = page.getByText(action.text, action.options);
                        if (action.nth !== undefined) locator = locator.nth(action.nth);
                        await locator.click();
                    } else if (action.selector) {
                        let locator = page.locator(action.selector);
                        if (action.nth !== undefined) locator = locator.nth(action.nth);
                        await locator.click();
                    }
                    break;

                case 'waitSelector': // Wait for a selector to appear
                    await page.waitForSelector(action.selector, { timeout: action.timeout || 30000 });
                    break;

                case 'waitForRole': // Wait for an element by role
                    await page.getByRole(action.role, action.options).waitFor({ timeout: action.timeout || 30000 });
                    break;

                case 'getByText': // Click an element by text - DEPRECATED: use 'click' with 'text' property instead, but keeping for backward capability or specific action intent
                    let locator = page.getByText(action.text, action.options);
                    if (action.nth !== undefined) locator = locator.nth(action.nth);
                    await locator.click();
                    break;

                case 'scroll': // Scroll to a specific position
                    await page.evaluate(({ x, y }) => {
                        window.scrollTo(x, y);
                    }, { x: action.x || 0, y: action.y || 0 });
                    break;

                case 'hover': // Hover over an element
                    await page.hover(action.selector);
                    break;

                case 'check': // Check a checkbox
                    await page.check(action.selector);
                    break;

                case 'uncheck': // Uncheck a checkbox
                    await page.uncheck(action.selector);
                    break;

                case 'selectOption': // Select an option in a dropdown
                    await page.selectOption(action.selector, action.value);
                    break;

                case 'type': // Type into an input field
                    await page.type(action.selector, action.value, { delay: action.delay || 100 });
                    break;

                case 'press': // Simulate a keyboard press
                    await page.press(action.selector, action.key);
                    break;

                case 'wait': // Wait for a specific amount of time
                    await page.waitForTimeout(action.timeout || 1000);
                    break;

                case 'focus': // Focus on an element
                    await page.focus(action.selector);
                    break;

                case 'setViewportSize': // Set the viewport size
                    await page.setViewportSize({ width: action.width || 800, height: action.height || 600 });
                    break;

                case 'waitNavigation': // Wait for navigation to complete
                    await page.waitForNavigation({ timeout: action.timeout || 30000 });
                    break;

                default:
                    console.warn(`Unknown action type: ${action.type}`);
                    if (logToDb) logToDb(`Unknown action type: ${action.type}`);
            }

            if (action.delay) {
                await page.waitForTimeout(action.delay);
            }
        } catch (e) {
            console.error(`Action ${action.type} failed:`, e);
            if (logToDb) logToDb(`Action ${action.type} failed: ${e.message}`);
            throw e; // Fail the pre-crawl actions if one fails? Or continue? Usually fail.
        }
    }
};

module.exports = { runCrawler, getCrawlProgress };
