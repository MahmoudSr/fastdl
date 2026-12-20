'use strict';
// Drives a real Chromium with the real extension, for test/browser-test.js: throwaway profiles in the
// temp folder, windows placed off screen, and no contact with the browser you use yourself.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Chromium or Chrome for Testing: $CHROMIUM, else Playwright's newest. (Branded Chrome can't load extensions this way.) */
function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const root = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  if (!fs.existsSync(root)) return null;
  const builds = fs.readdirSync(root).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => b.split('-')[1] - a.split('-')[1]);
  for (const build of builds) {
    for (const sub of fs.readdirSync(path.join(root, build))) {
      const exe = path.join(root, build, sub, 'chrome.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

/** Make a profile that saves downloads to `downloads` without asking. */
function newProfile(dir, downloads) {
  fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
  fs.mkdirSync(downloads, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), JSON.stringify({
    download: { default_directory: path.resolve(downloads), prompt_for_download: false },
    extensions: { ui: { developer_mode: true } },
  }));
}

/** One browser process, spoken to over a pipe (the DevTools protocol). */
class Browser {
  constructor(exe, profile) {
    this.lastId = 0;
    this.waiting = new Map();
    this.proc = spawn(exe, [`--user-data-dir=${path.resolve(profile)}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
      '--no-first-run', '--no-default-browser-check', '--window-position=-3000,-3000', '--window-size=600,400', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    this.exited = new Promise(resolve => this.proc.on('exit', code => {
      this.dead = true;
      for (const { reject } of this.waiting.values()) reject(new Error(`the browser exited (${code})`));
      this.waiting.clear();
      resolve(code);
    }));
    this.proc.stdio[3].on('error', () => {}); // it exited: reported above
    let buf = '';
    this.proc.stdio[4].setEncoding('utf8').on('data', d => {
      const parts = (buf + d).split('\0');
      buf = parts.pop();
      for (const p of parts) {
        const m = JSON.parse(p);
        const w = this.waiting.get(m.id);
        if (!w) continue;
        this.waiting.delete(m.id);
        if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result);
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.lastId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`${method} timed out`)); }, 15000);
      const done = f => v => { clearTimeout(timer); f(v); };
      this.waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      this.proc.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  async attach(targetId) { return (await this.send('Target.attachToTarget', { targetId, flatten: true })).sessionId; }

  async evaluate(session, expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, session);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  /** Open a page; resolves to its session. (A URL that turns into a download never loads: that's fine.) */
  async open(url) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const session = await this.attach(targetId);
    await this.send('Page.navigate', { url }, session).catch(() => {});
    await sleep(400);
    return session;
  }

  /** Really click an element (a page's own .click() isn't a user action to the browser). */
  async click(session, selector, button = 'left') {
    await this.evaluate(session, `document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'nearest' }); 1`);
    await sleep(100); // scrolling closes menus: let that happen first
    const [x, y] = await this.evaluate(session, `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await this.send('Input.dispatchMouseEvent', { type, x, y, button, clickCount: 1 }, session);
    await sleep(200); // let the page react
  }

  async loadExtension(dir) { return (await this.send('Extensions.loadUnpacked', { path: path.resolve(dir) })).id; }

  async workers(extensionId) {
    const { targetInfos } = await this.send('Target.getTargets');
    return targetInfos.filter(t => t.type === 'service_worker' && t.url.includes(extensionId));
  }

  /** Run code in one of an extension's own pages. Works whether or not its worker is awake. */
  async inExtension(id, page, expression) {
    const { targetId } = await this.send('Target.createTarget', { url: `chrome-extension://${id}/${page}` });
    await sleep(600);
    try { return await this.evaluate(await this.attach(targetId), expression); }
    finally { await this.send('Target.closeTarget', { targetId }).catch(() => {}); }
  }

  async close() {
    if (this.dead) return;
    await this.send('Browser.close').catch(() => {});
    await Promise.race([this.exited, sleep(5000)]);
    if (!this.dead) this.proc.kill();
  }
}

module.exports = { Browser, findChromium, newProfile, sleep };
