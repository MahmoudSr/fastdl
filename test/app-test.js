'use strict';
// Tests the real fastdl app on Windows: what happens to its window, its memory and its downloads
// when it goes to the tray and back. Runs a portable copy in the temp folder. About a minute.
// Build first:  cd app && npx tauri build --no-bundle
// Run:          node test/app-test.js [path\to\fastdl.exe]     (close fastdl first)
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { expectedId } = require('../scripts/pack-extension');

const EXE = path.resolve(process.argv[2] || path.join(__dirname, '..', 'app', 'src-tauri', 'target', 'release', 'fastdl.exe'));
const API = 'http://127.0.0.1:17385/v1';
const DEBUG = 19333;
const PARKED = 13000; // a bit more than PARK_TIME in windows.rs
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra !== '' ? `  ${extra}` : ''}`); if (!ok) failed++; };
const until = async (fn, ms = 10000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await fn(); if (v) return v; }
  return null;
};

/** One PowerShell kept open (starting one takes a second), with the window functions we need. */
class Shell {
  constructor() {
    this.proc = spawn('powershell', ['-NoProfile', '-Command', '-'], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.out = '';
    this.proc.stdout.on('data', d => { this.out += d; });
    this.n = 0;
    this.turn = this.raw(`Add-Type -Name W -Namespace F -MemberDefinition '[StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Ri, B; } public delegate bool P(IntPtr h, IntPtr l); [DllImport("user32.dll")] public static extern bool EnumWindows(P p, IntPtr l); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n); [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r); [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int t, bool b); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); public static string List(uint pid) { var o = new System.Text.StringBuilder(); EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) { var s = new System.Text.StringBuilder(200); GetWindowText(h, s, 200); R r; GetWindowRect(h, out r); if (s.Length > 0) o.Append(h + "|" + s + "|" + r.L + "," + r.T + "," + (r.Ri - r.L) + "," + (r.B - r.T) + ";"); } return true; }, IntPtr.Zero); return o.ToString(); }'`);
  }
  raw(cmd) {
    const mark = `#${++this.n}#`;
    this.proc.stdin.write(`${cmd}\n"${mark}"\n`);
    return until(() => { const i = this.out.indexOf(mark); if (i < 0) return null; const text = this.out.slice(0, i).trim(); this.out = this.out.slice(i + mark.length); return { text }; }, 30000).then(r => r?.text);
  }
  run(cmd) { return (this.turn = this.turn.then(() => this.raw(cmd))); }
  /** The app's visible windows: [{ handle, title, rect }]. */
  async windows(pid) {
    return (await this.run(`[F.W]::List(${pid})`)).split(';').filter(Boolean).map(w => { const [handle, title, rect] = w.split('|'); return { handle, title, rect }; });
  }
  close(handle) { return this.run(`[void][F.W]::PostMessage([IntPtr]${handle}, 0x10, 0, 0)`); } // WM_CLOSE = the X
  move(handle, rect) { return this.run(`[void][F.W]::MoveWindow([IntPtr]${handle}, ${rect}, $true)`); }
  /** The app and every process under it: { count, mb }. */
  async memory(pid) {
    const [count, mb] = (await this.run(`$a=Get-CimInstance Win32_Process; $i=@(${pid}); do{$n=$i.Count; $i+=@($a|?{$i -contains $_.ParentProcessId -and $i -notcontains $_.ProcessId}|%{$_.ProcessId})}while($i.Count -gt $n); $m=0; Get-CimInstance Win32_PerfRawData_PerfProc_Process|?{$i -contains $_.IDProcess}|%{$m+=$_.WorkingSetPrivate}; "$($i.Count) $([math]::Round($m/1MB,1))"`)).replace(',', '.').split(' ').map(Number);
    return { count, mb };
  }
  end() { this.proc.kill(); }
}

/** Run code in one of the app's pages ("index.html" or "confirm.html"), or null if it isn't there. */
async function inPage(page, expression) {
  const list = await fetch(`http://127.0.0.1:${DEBUG}/json`).then(r => r.json(), () => []);
  const t = list.find(x => x.type === 'page' && (page === 'confirm.html') === x.url.includes('confirm.html') && x.url.includes('tauri'));
  if (!t) return null;
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    return await new Promise(resolve => {
      ws.onmessage = e => resolve(JSON.parse(e.data).result?.result?.value ?? null);
      ws.onclose = () => resolve(null);
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
    });
  } catch { return null; } finally { ws.close(); }
}

(async () => {
  if (process.platform !== 'win32') { console.log('Windows only'); return; }
  if (!fs.existsSync(EXE)) { console.log(`Not built: ${EXE}`); process.exit(1); }
  if (/fastdl\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq fastdl.exe'], { encoding: 'utf8' }))) { console.log('Close fastdl first.'); process.exit(1); }

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fdl-app-'));
  const exe = path.join(base, 'fastdl.exe');
  const data = path.join(base, 'data');
  const listFile = path.join(data, 'downloads.json');
  fs.mkdirSync(data);
  fs.copyFileSync(EXE, exe);
  fs.writeFileSync(path.join(base, 'fastdl.ini'), '');
  const FILE = crypto.randomBytes(3 * 1024 * 1024);
  let slow = 0; // bytes per 100 ms
  const server = http.createServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': FILE.length });
    const step = slow;
    for (let i = 0; i < FILE.length && !res.destroyed; i += step) { res.write(FILE.subarray(i, i + step)); await sleep(100); }
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const link = name => `http://127.0.0.1:${server.address().port}/${name}`;
  const settings = more => ({ connections: 1, maxActive: 3, dir: path.join(base, 'files'), speedLimitKbps: 0, theme: 'dark', askBeforeDownload: true, closeToTray: true, trayHintShown: true, ...more });
  const seed = more => fs.writeFileSync(listFile, JSON.stringify({ settings: settings(more), items: [], next_id: 1 }));

  const shell = new Shell();
  let app;
  const start = (...args) => {
    const p = spawn(exe, args, { cwd: base, stdio: 'ignore', env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG} --remote-allow-origins=*` } });
    p.on('exit', code => { p.gone = true; p.code = code; });
    return p;
  };
  const main = async () => (await shell.windows(app.pid)).find(w => w.title === 'fastdl');
  const asking = async () => (await shell.windows(app.pid)).find(w => w.title.startsWith('New download'));
  const timed = async fn => { const t = Date.now(); const v = await until(fn); return [v, v ? `${Date.now() - t} ms` : 'never']; };
  const reopen = () => { start(); return timed(main); }; // a second launch asks the running one to open
  const ready = () => until(() => inPage('index.html', 'settings && document.querySelector("#list") ? 1 : 0'));
  async function post(route, body, origin) {
    const text = JSON.stringify(body);
    const key = Buffer.from(fs.readFileSync(path.join(data, 'extension-key.txt'), 'utf8').replace(/[^0-9a-f]/gi, ''), 'hex');
    const auth = crypto.createHmac('sha256', key).update(`add:${text}`).digest('hex');
    return fetch(`${API}/${route}`, { method: 'POST', body: text, headers: { Origin: `chrome-extension://${expectedId(null)}`, 'X-Fastdl-Auth': auth } });
  }

  try {
    // ---------- Close to the tray while a download runs, then open again ----------
    seed();
    app = start();
    let [w, ms] = await timed(main);
    check('fastdl opens', Boolean(w) && await ready(), ms);
    await sleep(1500);
    const open = await shell.memory(app.pid);
    slow = 20 * 1024; // 3 MB takes about 15 s
    await inPage('index.html', `addUrl(${JSON.stringify(link('tray.bin'))}); document.querySelector('[data-status="completed"]').click(); document.querySelector('[data-type="archive"]').click(); document.querySelector('[data-type="all"]').click(); window.sameWindow = true; 1`);
    await shell.move(w.handle, '150, 90, 900, 600');
    await sleep(500);
    const place = (await main()).rect;
    await shell.close(w.handle);
    check('the X hides it at once', Boolean(await until(async () => !(await main()), 1500)) && !app.gone);

    ([w, ms] = await reopen());
    check('opened again right away: the same window', await inPage('index.html', 'window.sameWindow === true') === true, ms);
    await sleep(PARKED);
    check('...and it stays open', Boolean(await main()) && await inPage('index.html', 'window.sameWindow === true') === true);

    slow = 12 * 1024; // the next one takes about 25 s
    await inPage('index.html', `addUrl(${JSON.stringify(link('long.bin'))}); 1`);
    await sleep(500);
    await shell.close((await main()).handle);
    await sleep(PARKED);
    const tray = await shell.memory(app.pid);
    check('in the tray: no browser processes are left', tray.count === 1 && !app.gone, `${open.mb} MB in ${open.count} processes -> ${tray.mb} MB in ${tray.count}`);
    const done = file => until(() => fs.existsSync(path.join(base, 'files', file)), 30000);
    await done('long.bin');
    check('downloads finish without a window, byte for byte', ['tray.bin', 'long.bin'].every(f => { try { return fs.readFileSync(path.join(base, 'files', f)).equals(FILE); } catch { return false; } }));

    ([w, ms] = await reopen());
    check('it opens again from the tray', Boolean(w) && await ready(), ms);
    await sleep(500);
    check('...in the same place and size', (await main())?.rect === place, `${place} -> ${(await main())?.rect}`);
    const view = await inPage('index.html', `[document.querySelector('#view-title').textContent, document.querySelector('.nav.on').dataset.status, list.children.length].join()`);
    check('...with the same view, and the finished downloads in it', view === 'Completed,completed,2', view);

    // ---------- Mini view ----------
    await inPage('index.html', 'setMini(true).then(() => 1)');
    await sleep(700);
    const miniPlace = (await main()).rect;
    check('mini view is only as tall as its content', await inPage('index.html', 'innerHeight <= Math.max(64, miniContentHeight()) + 2') === true, miniPlace);
    await shell.close((await main()).handle);
    await sleep(PARKED);
    await reopen();
    await ready();
    await sleep(500);
    check('mini view comes back as mini view, in its place', await inPage('index.html', 'mini && !document.querySelector("#mini").hidden') === true && (await main())?.rect === miniPlace, `${miniPlace} -> ${(await main())?.rect}`);
    await inPage('index.html', 'setMini(false).then(() => 1)');
    await sleep(500);

    // ---------- While there's no window: a download that asks, and a browser that wants to connect ----------
    await shell.close((await main()).handle);
    await sleep(PARKED);
    slow = FILE.length;
    for (const n of [1, 2]) {
      const sent = Date.now();
      await post('add', { url: link(`ask${n}.bin`) });
      ([w] = await timed(async () => await asking() && await inPage('confirm.html', `document.querySelector('#nd-name')?.value`) === `ask${n}.bin`));
      ms = `${Date.now() - sent} ms after the click`;
      check(n === 1 ? 'New download window opens from the tray' : '...and again for the next one', w, ms);
      check('...without opening the main window', !(await main()));
      await inPage('confirm.html', `document.querySelector('[data-answer="start"]').click(); 1`);
      check('...the answer starts the download and closes it', await done(`ask${n}.bin`) && await until(async () => !(await asking())) && !app.gone);
      await sleep(1000);
    }
    check('fastdl keeps running after its last window closes', !app.gone && (await post('ping', { nonce: 'x' })).ok);

    const request = crypto.randomBytes(16).toString('hex');
    const answer = post('pair', { request, browser: 'Chromium' }).then(r => r.json());
    await until(main);
    const asked = await until(() => inPage('index.html', `document.querySelector('#pair-req')?.open && document.querySelector('#pr-browser').textContent`));
    check('a browser that wants to connect opens the window and asks', asked === 'Chromium', asked);
    await inPage('index.html', `document.querySelector('#pair-req [value="allow"]').click(); 1`);
    check('...and Allow reaches the browser', (await answer).status === 'approved');

    // Open and close as fast as possible: one window, no crash.
    for (let i = 0; i < 6; i++) { start(); await sleep(120); const m = await main(); if (m) await shell.close(m.handle); await sleep(60); }
    await sleep(800);
    await reopen();
    await sleep(800);
    const left = (await shell.windows(app.pid)).filter(w => !w.title.endsWith('-siw')); // the single-instance helper's
    check('opening and closing it wildly leaves one working window', left.length === 1 && Boolean(await ready()) && !app.gone, JSON.stringify(left));

    // ---------- "Keep running in the tray" off ----------
    await inPage('index.html', `api.invoke('set_settings', { settings: { ...settings, closeToTray: false } }).then(() => 1)`);
    await shell.close((await main()).handle);
    check('tray switched off: the X quits fastdl', Boolean(await until(() => app.gone, 5000)) && app.code === 0, `exit code ${app.code}`);

    // ---------- Started with Windows, in the tray ----------
    seed({ closeToTray: false });
    app = start('--tray');
    await until(() => post('ping', { nonce: 'x' }).then(r => r.ok, () => false));
    await sleep(2500);
    const quiet = await shell.memory(app.pid);
    check('started in the tray: no window, no browser processes', quiet.count === 1 && !(await main()), `${quiet.mb} MB`);
    await post('add', { url: link('boot.bin') });
    await until(async () => await asking() && inPage('confirm.html', 'current != null'));
    await inPage('confirm.html', `document.querySelector('[data-answer="cancel"]').click(); 1`);
    await until(async () => !(await asking()));
    await sleep(1500);
    check('closing the New download window doesn\'t quit it', !app.gone);
    ([w, ms] = await reopen());
    check('the main window opens from there', Boolean(w) && await ready(), ms);
  } catch (e) {
    check('run', false, e.stack);
  } finally {
    if (app && !app.gone) { app.kill(); await sleep(1500); }
    shell.end(); server.closeAllConnections(); server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
