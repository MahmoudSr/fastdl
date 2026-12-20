'use strict';
// Hands browser downloads to the fastdl app. If fastdl isn't running (or isn't paired),
// Chrome downloads normally.

importScripts('common.js');

const getSettings = () => chrome.storage.local.get({ enabled: true, cookies: false, exactPage: false });

async function updateBadge() {
  const { enabled } = await getSettings();
  const { lastFallback } = await chrome.storage.local.get('lastFallback');
  const key = await getKey();
  const text = lastFallback ? '!' : !key ? 'pair' : enabled ? '' : 'off';
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color: lastFallback ? '#c2410c' : '#64748b' });
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  chrome.contextMenus.create({ id: 'fastdl-link', title: 'Download with fastdl', contexts: ['link'] });
  updateBadge();
  // Freshly installed and fastdl is open: ask it right away, so all that's left is clicking Allow.
  if (reason === 'install' && !(await getKey())) connect({ quiet: true });
});
chrome.runtime.onStartup.addListener(updateBadge);
chrome.storage.onChanged.addListener((_, area) => {
  if (area !== 'local') return;
  updateBadge();
  updateKeepAwake();
});

// ---------- Staying awake ----------
// Chrome stops this worker after 30 idle seconds and later starts it again from a copy in the
// browser's profile folder. Some portable setups unpack that folder again each time a browser window
// is launched, even while the browser is running. Chrome then can't start the worker any more, and
// downloads hang until the extension is turned off and on. A worker that never stops isn't affected,
// so while there are downloads to take over, an extension API call resets Chrome's idle timer.
const KEEP_AWAKE_MS = 20 * 1000;
let keepAwakeTimer = null;

async function updateKeepAwake() {
  const { enabled } = await getSettings();
  const key = await getKey();
  if (enabled && key) {
    keepAwakeTimer ??= setInterval(() => chrome.runtime.getPlatformInfo(), KEEP_AWAKE_MS);
  } else {
    clearInterval(keepAwakeTimer);
    keepAwakeTimer = null;
  }
}
updateKeepAwake();

// ---------- One-click pairing ----------
// The popup asks us to connect. The waiting happens here, not in the popup, because the popup
// closes as soon as you click into fastdl to press Allow. Progress goes to storage.session
// (cleared when the browser closes), where the popup picks it up.
const PAIR_TIMEOUT_MS = 2 * 60 * 1000;
const setPairing = state => chrome.storage.session.set({ pairing: { ...state, at: Date.now() } });
let connecting = null;

/** Start pairing, or join the attempt already running. `quiet`: say nothing if fastdl isn't open. */
function connect({ quiet = false } = {}) {
  connecting ||= runConnect()
    .catch(e => quiet && e.message === 'not-running' ? chrome.storage.session.remove('pairing') : setPairing({ state: e.message }))
    .finally(() => { connecting = null; });
  return connecting;
}

async function runConnect() {
  // Carry on with a request that an earlier (since stopped) service worker started, so fastdl
  // keeps showing the same window and code instead of refusing a second request.
  const { pairing: prev } = await chrome.storage.session.get('pairing');
  const resume = prev?.state === 'waiting' && prev.until > Date.now();
  const request = resume ? prev.request : toHex(crypto.getRandomValues(new Uint8Array(16)));
  const until = resume ? prev.until : Date.now() + PAIR_TIMEOUT_MS;
  const code = await pairCode(request);
  while (Date.now() < until) {
    // Each round is an extension API call, which also keeps this service worker from being stopped.
    await setPairing({ state: 'waiting', request, code, until });
    const r = await requestPairing(request);
    if (r.status === 'pending') continue;
    if (r.status !== 'approved') return setPairing({ state: r.status }); // denied | expired | busy
    const key = cleanKey(r.key);
    await verifyFastdl(key); // only keep a key that really works
    await chrome.storage.local.set({ key });
    await chrome.storage.local.remove('lastFallback');
    return setPairing({ state: 'paired' });
  }
  return setPairing({ state: 'expired' });
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (sender.id === chrome.runtime.id && msg?.type === 'connect') connect();
});

// Login cookies are only sent if you switched them on in the popup AND granted the permission.
async function cookiesFor(url) {
  const { cookies } = await getSettings();
  if (!cookies || !chrome.cookies) return '';
  const granted = await chrome.permissions.contains({ permissions: ['cookies'], origins: ['<all_urls>'] });
  if (!granted) return '';
  const list = await chrome.cookies.getAll({ url }).catch(() => []);
  return list.map(c => `${c.name}=${c.value}`).join('; ');
}

// ---------- Where a download came from (fastdl's "Open source page") ----------
const parseWeb = url => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u : null; } catch { return null; } };

/** The Referer a browser sends by default when you follow a link on `page` to `url`. */
function refererFor(page, url) {
  const from = parseWeb(page), to = parseWeb(url);
  if (!from || !to || (from.protocol === 'https:' && to.protocol === 'http:')) return null;
  return from.origin === to.origin ? from.href.split('#')[0] : `${from.origin}/`;
}

/**
 * The page a download was started from. Chrome gives us its referrer, which is the full page if the
 * file is on the same site, but only the site's address if the file is on another server. With
 * "Remember the exact page" on (an opt-in permission), we look for the tab it came from instead.
 */
async function sourcePage(referrer) {
  const from = parseWeb(referrer);
  if (from && (from.pathname !== '/' || from.search)) return from.href; // already exact
  const { exactPage } = await getSettings();
  if (!exactPage || !await chrome.permissions.contains({ permissions: ['tabs'] })) return from?.href || null;
  const fits = tab => {
    const u = !tab?.incognito && parseWeb(tab?.url);
    return u && (!from || u.origin === from.origin);
  };
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (fits(active)) return active.url;
  // A link that opens in a new tab: that tab is empty, the page is the tab that opened it.
  const opener = active?.openerTabId != null && await chrome.tabs.get(active.openerTabId).catch(() => null);
  if (fits(opener)) return opener.url;
  if (!from) return null;
  // You've already moved on to another tab: the tab of that site you used last.
  const tabs = (await chrome.tabs.query({})).filter(fits).sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs[0]?.url || from.href;
}

const send = async (url, referrer, page) =>
  sendToFastdl({ url, referrer: referrer || null, page: page || null, cookies: await cookiesFor(url) });

// When a download stays in Chrome, show "!" on the icon and remember why for the popup.
const REASONS = {
  'not-running': 'fastdl isn\'t running. Open the fastdl app.',
  'not-paired': 'The extension isn\'t paired with fastdl yet.',
  'wrong-key': 'The pairing key changed in fastdl. Pair again.',
  'in-browser': 'This site creates the file inside the browser, so only Chrome can save it.',
};

async function fellBack(code, url, detail) {
  const reason = REASONS[code] || `fastdl couldn't take it: ${detail || code}`;
  await chrome.storage.local.set({ lastFallback: { reason, url, time: Date.now() } });
  await chrome.action.setBadgeText({ text: '!' });
  await chrome.action.setBadgeBackgroundColor({ color: '#c2410c' });
}

/**
 * Hand a browser download to fastdl. Resolves to true if fastdl took it (Chrome's copy is then
 * cancelled and removed from its list), false if it stays in Chrome.
 *
 * Chrome's download is never paused: many servers can't continue a paused download, so pausing
 * and resuming could break it exactly when it has to stay in Chrome (fastdl closed, not paired,
 * or refusing). Handing over takes milliseconds; cancelling also deletes Chrome's partial file.
 */
async function takeOver(item) {
  const { enabled } = await getSettings();
  const url = item.finalUrl || item.url;
  if (!enabled || item.state !== 'in_progress') return false;
  if (item.incognito) return false; // keep private-window downloads in the browser
  if (item.byExtensionId === chrome.runtime.id) return false; // our own fallback download
  if (!/^https?:\/\//i.test(url)) { await fellBack('in-browser', url); return false; } // blob:/data: links
  try {
    // Not knowing the page must never stop a download.
    await send(url, item.referrer, await sourcePage(item.referrer).catch(() => item.referrer));
  } catch (e) {
    // fastdl isn't running, isn't paired, or refused it: Chrome carries on as if we weren't here.
    await fellBack(e.message, url, e.message);
    return false;
  }
  await chrome.downloads.cancel(item.id).catch(() => {});
  await chrome.downloads.erase({ id: item.id }).catch(() => {});
  await chrome.storage.local.remove('lastFallback');
  return true;
}

// Take downloads over while Chrome is still choosing the file name. Chrome waits for this before
// it shows its own "Save as" window (on by default in some browsers, e.g. Ungoogled Chromium), so
// for downloads fastdl takes, you only ever see fastdl's window. Anything fastdl doesn't take
// continues exactly as Chrome would have done it.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  let answered = false;
  const letChromeContinue = () => { if (!answered) { answered = true; suggest(); } };
  takeOver(item).then(taken => { if (!taken) letChromeContinue(); }, letChromeContinue);
  return true; // we answer asynchronously
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'fastdl-link' || !info.linkUrl) return;
  try {
    const page = tab?.incognito ? null : info.pageUrl;
    await send(info.linkUrl, refererFor(page, info.linkUrl), page);
  } catch (e) {
    await fellBack(e.message, info.linkUrl, e.message);
    chrome.downloads.download({ url: info.linkUrl }); // fall back to Chrome
  }
});
