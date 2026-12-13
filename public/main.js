const urlInput = document.getElementById('urlInput');
const crawlBtn = document.getElementById('startBtn');
const statusDiv = document.getElementById('status');
const historyList = document.getElementById('historyList');
const detailsSection = document.getElementById('detailsSection');
const resourcesList = document.getElementById('resourcesList');
const backBtn = document.getElementById('backBtn');
const historySection = document.querySelector('.history-section');

const isLocalApp = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
const getChoice = (name) => document.querySelector(`input[name=${name}]:checked`).value;
const setHidden = (el, hidden) => el.classList.toggle('hidden', hidden);

// Only show the fields that belong to the chosen options
function updateForm() {
    const source = getChoice('source');
    document.querySelectorAll('[data-source]').forEach(el => setHidden(el, !el.dataset.source.split(' ').includes(source)));
    document.getElementById('urlLabel').textContent = source === 'sitemap' ? 'Sitemap URL' : 'Start URL';
    urlInput.placeholder = source === 'sitemap' ? 'https://example.com/sitemap.xml' : 'https://example.com/';
    document.getElementById('urlHint').textContent = source === 'sitemap'
        ? 'Scans the pages in the sitemap and the links found on them.'
        : 'Scans this page and follows links on the same hostname.';

    const browser = getChoice('browser');
    setHidden(document.getElementById('tunnelPanel'), browser !== 'tunnel');
    document.getElementById('browserHint').textContent = {
        default: 'Runs in the background. Some sites block it during the steps before the scan.',
        visible: 'Opens a window you can watch. Only works when the app runs directly on this computer, not in Docker.',
        tunnel: 'Uses a separate, empty Chrome on your computer. The crawler can control it over your network until you close it.',
    }[browser];
}
document.querySelectorAll('input[name=source], input[name=browser]').forEach(el => el.addEventListener('change', () => {
    statusDiv.textContent = '';
    updateForm();
}));
setHidden(document.getElementById('visibleChoice'), !isLocalApp);
updateForm();

// Show in the closed panel whether something is filled in
const actionsInput = document.getElementById('actionsInput');
const scriptSelect = document.getElementById('scriptSelect');
let scripts = [];
let selectedScript = ''; // id of the loaded script, empty for a new one
const currentScript = () => scripts.find(s => String(s.id) === selectedScript);
function updateActionsBadge() {
    const badge = document.getElementById('actionsBadge');
    const text = actionsInput.value.trim();
    try {
        const steps = text ? JSON.parse(text) : [];
        if (!Array.isArray(steps)) throw new Error('not a list');
        const count = `${steps.length} step${steps.length === 1 ? '' : 's'}`;
        const saved = currentScript();
        badge.textContent = !steps.length ? 'none' : saved ? `${saved.name}: ${count}` : count;
        badge.classList.remove('badge-error');
        return true;
    } catch (e) {
        badge.textContent = 'invalid JSON';
        badge.classList.add('badge-error');
        return false;
    }
}
actionsInput.addEventListener('input', updateActionsBadge);
updateActionsBadge();

// Saved scripts
const scriptName = document.getElementById('scriptName');
const scriptMessage = document.getElementById('scriptMessage');

function hasUnsavedScript() {
    const saved = currentScript() || { name: '', content: '' };
    return actionsInput.value.trim() !== saved.content || scriptName.value.trim() !== saved.name;
}

function renderScripts() {
    scriptSelect.replaceChildren(new Option('New script', ''), ...scripts.map(s => new Option(s.name, s.id)));
    scriptSelect.value = selectedScript;
    const isSaved = !!currentScript();
    document.getElementById('scriptSave').textContent = isSaved ? 'Save changes' : 'Save';
    setHidden(document.getElementById('scriptCopy'), !isSaved);
    setHidden(document.getElementById('scriptDelete'), !isSaved);
    updateActionsBadge();
}

function loadScript(id) {
    selectedScript = id;
    const script = currentScript() || { name: '', content: '' };
    scriptName.value = script.name;
    actionsInput.value = script.content;
    renderScripts();
}

async function scriptRequest(path, method, body) {
    const res = await fetch(`/api/scripts${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    return data;
}

async function refreshScripts() {
    scripts = await scriptRequest('', 'GET');
    renderScripts();
}

async function saveScript(asNew) {
    try {
        const path = asNew || !selectedScript ? '' : `/${selectedScript}`;
        const saved = await scriptRequest(path, path ? 'PUT' : 'POST', { name: scriptName.value, content: actionsInput.value });
        selectedScript = String(saved.id);
        await refreshScripts();
        scriptMessage.textContent = `Saved "${saved.name}".`;
    } catch (err) {
        scriptMessage.textContent = `Not saved: ${err.message}`;
    }
}

scriptSelect.addEventListener('change', () => {
    scriptMessage.textContent = '';
    if (hasUnsavedScript() && !confirm('You have unsaved changes in this script. Discard them?')) {
        scriptSelect.value = selectedScript;
        return;
    }
    loadScript(scriptSelect.value);
});
document.getElementById('scriptSave').addEventListener('click', () => saveScript(false));
document.getElementById('scriptCopy').addEventListener('click', () => saveScript(true));
document.getElementById('scriptDelete').addEventListener('click', async () => {
    const script = currentScript();
    if (!confirm(`Delete the script "${script.name}"? This cannot be undone.`)) return;
    try {
        await scriptRequest(`/${script.id}`, 'DELETE');
        selectedScript = '';
        await refreshScripts();
        loadScript('');
        scriptMessage.textContent = `Deleted "${script.name}".`;
    } catch (err) {
        scriptMessage.textContent = `Not deleted: ${err.message}`;
    }
});
// Enter in the name field saves the script instead of starting a scan
scriptName.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    saveScript(false);
});
refreshScripts().catch(err => { scriptMessage.textContent = `Could not load the saved scripts: ${err.message}`; });

// Crawler settings (persisted in localStorage)
const SETTING_FIELDS = ['sameDomainDelaySecs', 'maxConcurrency', 'maxRequestsPerMinute', 'navigationTimeoutSecs', 'requestHandlerTimeoutSecs', 'maxRequestRetries'];
const savedSettings = JSON.parse(localStorage.getItem('crawlerSettings') || '{}');
SETTING_FIELDS.forEach(name => {
    const el = document.getElementById(name);
    if (!el) return;
    if (savedSettings[name] !== undefined) el.value = savedSettings[name];
    el.addEventListener('input', () => {
        const current = JSON.parse(localStorage.getItem('crawlerSettings') || '{}');
        current[name] = el.value;
        localStorage.setItem('crawlerSettings', JSON.stringify(current));
        updateSettingsBadge();
    });
});
function updateSettingsBadge() {
    const changed = SETTING_FIELDS.filter(name => document.getElementById(name).value !== '').length;
    document.getElementById('settingsBadge').textContent = changed ? `${changed} changed` : 'default';
}
updateSettingsBadge();

// URL list upload: show how many URLs the file contains
const urlFileInput = document.getElementById('urlFileInput');
const urlFileInfo = document.getElementById('urlFileInfo');
const clearFileBtn = document.getElementById('clearFileBtn');

urlFileInput.addEventListener('change', async () => {
    const file = urlFileInput.files[0];
    if (!file) {
        urlFileInfo.textContent = '';
        clearFileBtn.classList.add('hidden');
        return;
    }
    const text = await file.text();
    const count = new Set(text.match(/https?:\/\/[^\s"'<>,;]+/gi) || []).size;
    urlFileInfo.textContent = count
        ? `${count} URL${count === 1 ? '' : 's'} found.`
        : 'No http(s) URLs found in this file.';
    clearFileBtn.classList.remove('hidden');
});

clearFileBtn.addEventListener('click', () => {
    urlFileInput.value = '';
    urlFileInput.dispatchEvent(new Event('change'));
});

// Local Chrome (tunnel)
const tunnelStatus = document.getElementById('tunnelStatus');
const tunnelMessage = document.getElementById('tunnelMessage');
let tunnelConnected = false;

['chromePath', 'tunnelDomains'].forEach(id => {
    const el = document.getElementById(id);
    el.value = localStorage.getItem(id) || el.value;
    el.addEventListener('input', () => localStorage.setItem(id, el.value));
});

async function refreshTunnel() {
    try {
        const t = await (await fetch('/api/tunnel')).json();
        tunnelStatus.textContent = !t.connected ? 'not connected' : t.inUse ? 'in use' : 'connected';
        tunnelStatus.title = t.connected ? t.domains.join(', ') : '';
        tunnelStatus.classList.toggle('badge-ok', t.connected);
        // Select it when it connects, so it isn't forgotten
        if (t.connected && !tunnelConnected && !t.inUse) {
            document.querySelector('input[name=browser][value=tunnel]').checked = true;
            updateForm();
        }
        tunnelConnected = t.connected;
    } catch (err) {
        tunnelStatus.textContent = 'unknown';
    }
}
refreshTunnel();
setInterval(refreshTunnel, 3000);

document.getElementById('tunnelScriptBtn').addEventListener('click', async () => {
    const res = await fetch('/api/tunnel/script', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            chromePath: document.getElementById('chromePath').value,
            domains: document.getElementById('tunnelDomains').value,
        }),
    });
    const data = await res.json();
    if (data.error) {
        tunnelMessage.textContent = data.error;
        return;
    }
    const box = document.getElementById('tunnelScript');
    box.value = data.script;
    box.classList.remove('hidden');
    try {
        await navigator.clipboard.writeText(data.script);
        tunnelMessage.textContent = 'Copied. Open PowerShell, paste it and press Enter. The script works for 12 hours; keep it private.';
    } catch (err) {
        box.select();
        tunnelMessage.textContent = 'Copy the text below, paste it in PowerShell and press Enter.';
    }
});

// Load history on start
fetchHistory();

document.getElementById('crawlForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fail = (message, field) => {
        statusDiv.textContent = message;
        if (field) field.focus();
    };
    statusDiv.textContent = '';

    const source = getChoice('source');
    const browser = getChoice('browser');
    const maxPages = document.getElementById('maxPagesInput').value;
    const urlKeyword = document.getElementById('keywordInput').value;
    const actionsJson = actionsInput.value.trim();
    const formData = new FormData();

    if (source === 'list') {
        if (!urlFileInput.files[0]) return fail('Choose a file with URLs.', urlFileInput);
        formData.append('urlFile', urlFileInput.files[0]);
        formData.append('followLinks', document.getElementById('followLinksInput').checked);
    } else {
        let url = urlInput.value.trim();
        if (url && !/^[a-z]+:\/\//i.test(url)) url = `https://${url}`;
        if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return fail('Enter a valid URL.', urlInput);
        urlInput.value = url;
        formData.append('url', url);
    }
    if (browser === 'tunnel' && !tunnelConnected) {
        return fail('Your Chrome is not connected. Run the script first, or choose another browser.');
    }
    if (!updateActionsBadge()) {
        document.getElementById('actionsPanel').open = true;
        return fail('The steps before the scan are not valid JSON.', actionsInput);
    }

    formData.append('maxPages', maxPages ? parseInt(maxPages) : ''); // empty = no limit
    SETTING_FIELDS.forEach(name => {
        const el = document.getElementById(name);
        if (el && el.value !== '') formData.append(name, el.value);
    });
    formData.append('urlKeyword', urlKeyword);
    formData.append('isSitemap', source === 'sitemap');
    formData.append('useTunnel', browser === 'tunnel');
    formData.append('headless', browser !== 'visible');
    if (actionsJson) formData.append('actions', actionsJson);

    crawlBtn.disabled = true;
    try {
        const res = await fetch('/api/crawl', {
            method: 'POST',
            body: formData
        });
        const data = await res.json();

        if (data.crawlId) {
            window.location.href = `/status.html?id=${data.crawlId}`;
        } else {
            statusDiv.textContent = 'Error: ' + (data.error || 'No crawl ID returned.');
        }
    } catch (err) {
        statusDiv.textContent = 'Error starting scan: ' + err.message;
    }
    crawlBtn.disabled = false;
});

backBtn.addEventListener('click', () => {
    detailsSection.classList.add('hidden');
    historySection.classList.remove('hidden');
});

async function fetchHistory() {
    try {
        const res = await fetch('/api/crawls');
        const crawls = await res.json();
        renderHistory(crawls);
    } catch (err) {
        historyList.textContent = 'Failed to load history';
    }
}

function formatBytes(bytes) {
    if (bytes < 1000) return `${bytes} B`;
    if (bytes < 1000000) return `${(bytes / 1000).toFixed(0)} KB`;
    return `${(bytes / 1000000).toFixed(1)} MB`;
}

function renderHistory(crawls) {
    historyList.innerHTML = '';
    if (crawls.length === 0) {
        historyList.innerHTML = '<p>No crawls yet.</p>';
        return;
    }

    const total = document.createElement('p');
    total.className = 'history-total';
    total.textContent = `${crawls.length} crawl${crawls.length === 1 ? '' : 's'}`;
    historyList.appendChild(total);

    const sizes = new Map();
    crawls.forEach(crawl => {
        const div = document.createElement('div');
        div.className = 'history-item';

        const info = document.createElement('div');
        info.className = 'history-info';
        const name = document.createElement('strong');
        name.textContent = crawl.root_url;
        const size = document.createElement('small');
        size.textContent = '...';
        sizes.set(String(crawl.id), size);
        info.append(name, ` (${crawl.status})`, size);

        const date = document.createElement('span');
        date.className = 'history-date';
        // The database stores UTC
        date.textContent = new Date(crawl.timestamp.replace(' ', 'T') + 'Z').toLocaleString();

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'small-btn delete-btn';
        remove.textContent = 'Delete';
        remove.setAttribute('aria-label', `Delete crawl of ${crawl.root_url}`);
        remove.addEventListener('click', (e) => {
            e.stopPropagation();
            deleteCrawl(crawl, size.textContent, remove);
        });

        div.append(info, date, remove);
        div.addEventListener('click', () => { window.location.href = `/status.html?id=${crawl.id}`; });
        historyList.appendChild(div);
    });

    loadSizes(sizes, total);
}

async function loadSizes(sizes, total) {
    try {
        const stats = await (await fetch('/api/crawl-stats')).json();
        sizes.forEach((el, id) => {
            const s = stats.crawls[id] || { pages: 0, resources: 0, bytes: 0 };
            el.textContent = `${s.pages.toLocaleString()} page${s.pages === 1 ? '' : 's'}, ${s.resources.toLocaleString()} results, about ${formatBytes(s.bytes)}`;
        });
        total.textContent += `, database ${formatBytes(stats.databaseBytes)}`;
    } catch (err) {
        sizes.forEach(el => { el.textContent = ''; });
    }
}

async function deleteCrawl(crawl, size, button) {
    if (!confirm(`Delete this crawl and all its results?\n\n${crawl.root_url}\n${size}\n\nThis cannot be undone.`)) return;
    button.disabled = true;
    button.textContent = 'Deleting...';
    try {
        const res = await fetch(`/api/crawls/${crawl.id}`, { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok && res.status !== 404) throw new Error(data.error);
        await fetchHistory();
    } catch (err) {
        button.disabled = false;
        button.textContent = 'Delete';
        alert(`Could not delete: ${err.message}`);
    }
}

async function showDetails(id) {
    historySection.classList.add('hidden');
    detailsSection.classList.remove('hidden');
    resourcesList.innerHTML = 'Loading...';

    try {
        const res = await fetch(`/api/crawls/${id}`);
        const resources = await res.json();
        renderResources(resources);
    } catch (err) {
        resourcesList.textContent = 'Error loading details';
    }
}

function renderResources(resources) {
    if (resources.length === 0) {
        resourcesList.innerHTML = '<p>No resources found.</p>';
        return;
    }

    let html = `
        <table>
            <thead>
                <tr>
                    <th>Status</th>
                    <th>Type</th>
                    <th>URL</th>
                    <th>Source Page</th>
                </tr>
            </thead>
            <tbody>
    `;

    resources.forEach(res => {
        const statusClass = `status-${res.status_code}`;
        html += `
            <tr>
                <td class="${statusClass}">${res.status_code}</td>
                <td>${res.type}</td>
                <td title="${res.url}">${res.url.substring(0, 50)}${res.url.length > 50 ? '...' : ''}</td>
                <td title="${res.source_page_url}">${res.source_page_url ? (res.source_page_url.substring(0, 30) + '...') : '-'}</td>
            </tr>
        `;
    });

    html += '</tbody></table>';
    resourcesList.innerHTML = html;
}
