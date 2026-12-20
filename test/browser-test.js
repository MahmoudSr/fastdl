'use strict';
// Tests the extension and fastdl's window in a real Chromium, with the app's real endpoint
// (app/src-tauri/src/bridge.rs, run headless by examples/bridge_check.rs). About a minute.
// Run: node test/browser-test.js     (port 17385 must be free: close fastdl first)
// Needs Chromium: `npx playwright install chromium`, or set CHROMIUM to a chrome.exe.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { execFileSync, spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { expectedId } = require('../scripts/pack-extension');
const { Browser, findChromium, newProfile, sleep } = require('./browser');

const ROOT = path.join(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const ID = expectedId(null);
let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  ${extra}` : ''}`);
  if (!ok) failed++;
};
const until = async (fn, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v; }
  return null;
};
const walk = dir => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

/** fastdl's endpoint, already paired and not asking before downloads. */
async function startApp(data) {
  const crate = path.join(ROOT, 'app', 'src-tauri');
  const cargo = process.env.CARGO || path.join(os.homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
  execFileSync(cargo, ['build', '--quiet', '--example', 'bridge_check'], { cwd: crate, stdio: ['ignore', 'ignore', 'pipe'] });
  fs.mkdirSync(data, { recursive: true });
  const app = spawn(path.join(crate, 'target', 'debug', 'examples', process.platform === 'win32' ? 'bridge_check.exe' : 'bridge_check'), [data]);
  const lines = [];
  readline.createInterface({ input: app.stdout }).on('line', l => lines.push(l));
  const next = async (prefix, from = lines.length) => {
    const hit = await until(() => lines.slice(from).find(l => l.startsWith(prefix)), 10000);
    if (!hit) throw new Error(lines.includes('PORT-BUSY') ? 'port 17385 is in use: close fastdl and run again' : `no ${prefix} from fastdl`);
    return hit;
  };
  const say = (line, reply) => { const from = lines.length; app.stdin.write(`${line}\n`); return next(reply, from); };
  await next('READY', 0);
  const request = '0123456789abcdef0123456789abcdef';
  const answer = fetch('http://127.0.0.1:17385/v1/pair', { method: 'POST', headers: { Origin: `chrome-extension://${ID}` }, body: JSON.stringify({ request, browser: 'test' }) });
  app.stdin.write(`allow ${(await next('ASK', 0)).split(' ')[1]}\n`);
  const { key } = await (await answer).json();
  await say('stop-asking', 'ASKING-OFF');
  // One question at a time, so parallel tests don't read each other's answer.
  let turn = Promise.resolve();
  const items = () => (turn = turn.then(async () => JSON.parse((await say('list', 'LIST')).slice(5)).items));
  return { key, items, stop: () => { app.stdin.end(); app.kill(); } };
}

/** Pages under any path, files under /file/<name>. */
const startSite = html => new Promise(resolve => {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/file/')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${path.basename(req.url)}"`, 'Content-Length': 1000 });
      res.end(Buffer.alloc(1000, 1));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html());
    }
  });
  server.listen(0, () => resolve({ port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } }));
});

async function main(exe) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fdl-browser-'));
  const browsers = [];
  const launch = profile => { const b = new Browser(exe, profile); browsers.push(b); return b; };
  let app, files, pages;

  /** A browser with the extension, paired. `extra`: more extension settings. */
  async function withExtension(name, { extension = EXTENSION, extra = {} } = {}) {
    const profile = path.join(base, name);
    const downloads = path.join(base, `${name}-downloads`);
    newProfile(profile, downloads);
    const b = launch(profile);
    const id = await b.loadExtension(extension);
    await sleep(800);
    await b.inExtension(id, 'popup.html', `chrome.storage.local.set(${JSON.stringify({ key: app.key, ...extra })})`);
    return { b, id, profile, downloads };
  }
  const inFastdl = name => until(async () => (await app.items()).find(i => i.name === name));

  // ---------- A portable browser whose profile is unpacked again while it runs ----------
  // (The report: the extension still looked active, but downloads did nothing until it was turned off and on.)
  async function profileReplaced() {
    const { b, id, profile } = await withExtension('replaced');
    const dir = path.join(profile, 'Default', 'Service Worker');
    const copy = walk(dir).map(f => [f, (() => { try { return fs.readFileSync(f); } catch { return null; } })()]);
    for (const [f] of copy) { try { fs.unlinkSync(f); } catch { /* in use: an unzip can't replace it either */ } }
    for (const [f, data] of copy) if (data) { try { fs.writeFileSync(f, data); } catch { /* in use */ } }
    const second = launch(profile); // opens a window in the first one
    await second.exited;
    await sleep(38000); // longer than Chrome lets an idle worker live
    check('profile replaced: the extension is still awake', (await b.workers(id)).length === 1);
    await b.open(`http://127.0.0.1:${files.port}/file/replaced.bin`);
    check('profile replaced: downloads still reach fastdl', Boolean(await inFastdl('replaced.bin')));
  }

  async function switchedOff() {
    const { b, id, downloads } = await withExtension('off', { extra: { enabled: false } });
    await b.open(`http://127.0.0.1:${files.port}/file/off.bin`);
    check('switched off: Chrome downloads as usual', Boolean(await until(() => fs.existsSync(path.join(downloads, 'off.bin')))));
    check('switched off: the extension lets its worker sleep', Boolean(await until(async () => !(await b.workers(id)).length, 45000)));
  }

  // ---------- Where a download came from ----------
  const gallery = () => `http://127.0.0.1:${pages.port}/gallery/page?id=7`;
  async function clickLink(b, link, name) {
    const page = await b.open(`${gallery()}&name=${name}`);
    await b.click(page, `#${link}`);
    const it = await inFastdl(`${link}-${name}.bin`);
    return { page: it?.page, expected: `${gallery()}&name=${name}`, session: page };
  }

  async function sourceByDefault() {
    const { b, id } = await withExtension('default');
    let r = await clickLink(b, 'same', 'd');
    check('file on the same site: the exact page', r.page === r.expected, r.page);
    r = await clickLink(b, 'cross', 'd');
    check('file on another server: the site (no extra permission)', r.page === `http://127.0.0.1:${pages.port}/`, r.page);
    r = await clickLink(b, 'noref', 'd');
    check('a page that hides itself: not known, but still downloaded', r.page === null, String(r.page));
    const popup = await b.inExtension(id, 'popup.html', 'new Promise(r => setTimeout(() => r(["enabled", "cookies", "exactPage"].map(i => document.getElementById(i).checked).join()), 500))');
    check('popup: the opt-in switches start off', popup === 'true,false,false', popup);
  }

  async function sourceExact() {
    // Chrome's permission question can't be answered by a test, so this copy has the permission from the start.
    const extension = path.join(base, 'extension-with-tabs');
    fs.cpSync(EXTENSION, extension, { recursive: true });
    const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8'));
    manifest.permissions.push('tabs');
    manifest.optional_permissions = manifest.optional_permissions.filter(p => p !== 'tabs');
    fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify(manifest));
    const { b } = await withExtension('exact', { extension, extra: { exactPage: true } });
    for (const [link, what] of [['same', 'same site'], ['cross', 'another server'], ['blank', 'another server, in a new tab'], ['noref', 'a page that hides itself']]) {
      const r = await clickLink(b, link, 'e');
      check(`exact page on, ${what}: the exact page`, r.page === r.expected, r.page);
    }
    // Two tabs of the same site, and you switch to a different site before the download starts.
    await b.open(`${gallery()}&name=old`);
    const page = await b.open(`${gallery()}&name=late`);
    await b.evaluate(page, `setTimeout(() => document.querySelector('#cross').click(), 1200); 1`);
    await b.open(`http://localhost:${files.port}/elsewhere`);
    const it = await inFastdl('cross-late.bin');
    check('exact page on, you moved to another tab: not that other tab', it?.page === `${gallery()}&name=late`, it?.page);
  }

  // ---------- The right-click menu in fastdl's window (with its built-in preview data) ----------
  async function rowMenu() {
    newProfile(path.join(base, 'window'), path.join(base, 'window-downloads'));
    const b = launch(path.join(base, 'window'));
    const w = await b.open(pathToFileURL(path.join(ROOT, 'app', 'ui', 'index.html')).href);
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1040, height: 660, deviceScaleFactor: 1, mobile: false }, w);
    const js = code => b.evaluate(w, code);
    const key = async (k, code) => { for (const type of ['keyDown', 'keyUp']) await b.send('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: code }, w); };
    const row = id => `.item[data-id="${id}"]`;
    const isOpen = () => js(`document.querySelector('#row-menu').matches(':popover-open')`);
    const entries = () => js(`[...document.querySelectorAll('#row-menu button')].map(b => (b.disabled ? '-' : '') + b.textContent).join('|')`);
    await js(`window.copied = []; navigator.clipboard.writeText = async t => { copied.push(t); }; 1`);

    await b.click(w, row(8), 'right');
    check('right-click opens the menu', await isOpen() && await entries() === 'Open source page|Open source link|Copy page address|Copy link address', await entries());
    check('...and selects that download', await js('[...selected].join()') === '8');
    await key('ArrowDown', 40);
    check('arrow keys move in it', await js('document.activeElement.dataset.menu') === 'open-link');
    await key('Delete', 46);
    check('Del in the menu doesn\'t ask to remove', !await js(`document.querySelector('#confirm-remove').open`));
    await key('Escape', 27);
    check('Esc closes only the menu', !await isOpen() && await js('selected.size') === 1);
    await b.click(w, row(8), 'right');
    await b.click(w, '[data-menu="open-page"]');
    const toast = await js(`document.querySelector('#toast').textContent`);
    check('Open source page opens the page', toast === 'Would open https://example.com/datasets/weather?year=2026' && !await isOpen(), toast);
    await b.click(w, row(8), 'right');
    await b.click(w, '[data-menu="copy-link"]');
    check('Copy link address', await js('copied.join()') === 'https://example.com/dataset.tar.gz');

    await b.click(w, row(3), 'right');
    check('only the site is known: it says so', (await entries()).startsWith('Open source site|'));
    await b.click(w, row(1), 'right'); // while the other menu is still open
    check('right-clicking another download moves the menu there', await js('[...selected].join()') === '1' && await isOpen());
    check('nothing known: page items are off, link items work', await entries() === '-Source page not known|Open source link|-Copy page address|Copy link address', await entries());
    await js('openRowMenu(6, 5000, 5000); 1');
    const fits = await js(`(() => { const r = document.querySelector('#row-menu').getBoundingClientRect(); return r.right <= innerWidth && r.bottom <= innerHeight && r.left >= 0; })()`);
    check('near the edge it stays inside the window', fits);
    await js(`api.invoke('remove_many', { ids: [6] })`);
    check('it closes when its download is removed', !await isOpen());
  }

  try {
    files = await startSite(() => '<title>files</title>');
    pages = await startSite(() => `<script>
      const name = new URLSearchParams(location.search).get('name');
      const other = 'http://localhost:${files.port}';
      document.write(['same', 'cross', 'blank', 'noref'].map(id => '<p><a id="' + id + '" href="' + (id === 'same' ? '' : other) + '/file/' + id + '-' + name + '.bin"'
        + (id === 'blank' ? ' target="_blank" rel="opener"' : id === 'noref' ? ' rel="noreferrer"' : '') + '>' + id + '</a></p>').join(''));
    </script>`);
    app = await startApp(path.join(base, 'app'));
    const tests = { profileReplaced, switchedOff, sourceByDefault, sourceExact, rowMenu };
    await Promise.all(Object.entries(tests).map(([name, t]) => t().catch(e => check(name, false, e.stack))));
  } catch (e) {
    check('start', false, e.message);
  } finally {
    await Promise.all(browsers.map(b => b.close()));
    app?.stop(); files?.close(); pages?.close();
    await sleep(500);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

(async () => {
  const exe = findChromium();
  if (!exe) { console.log('No Chromium found. Run `npx playwright install chromium`, or set CHROMIUM.'); process.exit(1); }
  await main(exe);
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
