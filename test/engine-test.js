'use strict';
// Tests the Rust engine (app/src-tauri) against the local throttled test server.
// Run: node test/engine-test.js   (builds the engine_check example first)
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { startServer } = require('./server');

const crate = path.join(__dirname, '..', 'app', 'src-tauri');
const cargo = path.join(os.homedir(), '.cargo', 'bin', 'cargo');
console.log('Building engine_check...');
execFileSync(cargo, ['build', '--release', '--example', 'engine_check'], { cwd: crate, stdio: 'inherit' });
const bin = path.join(crate, 'target', 'release', 'examples', 'engine_check.exe');

const hashFile = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!ok) failed++;
};

// The engine runs in a child process, so the server must keep serving meanwhile: use async spawn.
function run(url, conns, pauseMs, env = {}) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fdl-engine-'));
  const args = [url, out, String(conns)];
  if (pauseMs) args.push(String(pauseMs));
  const t0 = Date.now();
  return new Promise(resolve => {
    const p = require('child_process').spawn(bin, args, { env: { ...process.env, ...env } });
    let text = '';
    p.stdout.on('data', d => { text += d; });
    p.stderr.on('data', d => { text += d; });
    p.on('exit', () => {
      const m = /DONE ([\d.]+) (.+)/.exec(text);
      resolve({ out, text, secs: m ? Number(m[1]) : null, file: m ? m[2].trim() : null, wall: (Date.now() - t0) / 1000 });
    });
  });
}

(async () => {
  const s = await startServer({ size: 40 * 1024 * 1024, perConnBps: 2 * 1024 * 1024 });
  const speeds = {};
  for (const c of [1, 8]) {
    const r = await run(s.url, c);
    const ok = r.file && hashFile(r.file) === s.sha256;
    speeds[c] = r.secs ? 40 / r.secs : 0;
    check(`${c} connection(s) -> file matches`, ok, ok ? `${speeds[c].toFixed(1)} MB/s` : r.text.trim());
    fs.rmSync(r.out, { recursive: true, force: true });
  }
  check('8 connections at least 4x faster than 1', speeds[8] > speeds[1] * 4, `${(speeds[8] / speeds[1]).toFixed(1)}x`);
  s.close();

  const f = await startServer({ size: 20 * 1024 * 1024, perConnBps: 8 * 1024 * 1024, dropRate: 0.01 });
  let r = await run(f.url, 8);
  check('survives dropped connections', r.file && hashFile(r.file) === f.sha256, r.file ? '' : r.text.trim());
  fs.rmSync(r.out, { recursive: true, force: true });
  f.close();

  const p = await startServer({ size: 30 * 1024 * 1024, perConnBps: 1024 * 1024 });
  r = await run(p.url, 8, 2500);
  check('pause + resume keeps file correct', r.file && hashFile(r.file) === p.sha256 && /PAUSED/.test(r.text), r.file ? '' : r.text.trim());
  fs.rmSync(r.out, { recursive: true, force: true });
  p.close();

  // A server that sends the wrong part of the file must never produce a "completed" file.
  const w = await startServer({ size: 8 * 1024 * 1024, perConnBps: 16 * 1024 * 1024, wrongRange: true });
  r = await run(w.url, 8);
  check('wrong-part server is rejected, not saved as done', !r.file && /FAILED/.test(r.text), r.text.trim().split('\n').pop());
  fs.rmSync(r.out, { recursive: true, force: true });
  w.close();

  // ---- A bad network: retry instead of failing (the "failed again after Retry" report) ----
  const ok = (srv, r) => r.file && hashFile(r.file) === srv.sha256;
  const scenario = async (name, opts, conns, test, env) => {
    const srv = await startServer(opts);
    const r = await run(srv.url, conns, 0, env);
    const res = test(srv, r);
    check(name, res.pass, res.note ?? (ok(srv, r) ? `${r.wall.toFixed(1)}s` : r.text.trim().split('\n').pop()));
    fs.rmSync(r.out, { recursive: true, force: true });
    srv.close();
  };
  const MB = 1024 * 1024;
  await scenario('first request reset once -> retried, completes', { size: 8 * MB, perConnBps: 4 * MB, resetFirst: 1 }, 8,
    (s, r) => ({ pass: ok(s, r) }));
  await scenario('no-range server drops half way -> restarted, completes', { size: 8 * MB, perConnBps: 4 * MB, noRanges: true, dropOnceAt: 4 * MB }, 8,
    (s, r) => ({ pass: ok(s, r) }));
  await scenario('busy server (503) at the start -> waits, completes', { size: 8 * MB, perConnBps: 4 * MB, busyFirst: 2 }, 8,
    (s, r) => ({ pass: ok(s, r) && s.stats.requests > 2 }));
  // 16 MB over 4 connections at 1 MB/s each = ~4 s of data; the network is gone for 20 s of it.
  await scenario('network down 20 s mid-download -> completes, connections come back', { size: 16 * MB, perConnBps: MB, outageAt: 1500, outageFor: 20000 }, 4,
    (s, r) => ({ pass: ok(s, r) && r.wall < 30, note: `${r.wall.toFixed(1)}s (limit 30 s)` }));
  await scenario('network down 90 s (router restart) -> completes', { size: 8 * MB, perConnBps: MB, outageAt: 1500, outageFor: 90000 }, 4,
    (s, r) => ({ pass: ok(s, r) }));
  await scenario('network never comes back -> fails after the give-up time, saying so',
    { size: 16 * MB, perConnBps: MB, outageAt: 1500, outageFor: 10 * 60000 }, 4,
    (s, r) => ({ pass: !r.file && /No connection for 8 seconds/.test(r.text) && r.wall < 25, note: `${r.wall.toFixed(1)}s` }), { FASTDL_GIVE_UP_SECS: '8' });
  await scenario('HTTP 404 still fails at once', { size: MB, fixedStatus: 404 }, 8,
    (s, r) => ({ pass: !r.file && /HTTP 404/.test(r.text) && s.stats.requests === 1 && r.wall < 5, note: `${s.stats.requests} request(s)` }));
  // 1.5 s in, the server drops the transfers and answers everything with 503, for good.
  await scenario('server busy (503) for good mid-download -> gives up on time, not hammering it',
    { size: 16 * MB, perConnBps: MB, outageAt: 1500, outageFor: 10 * 60000, outageStatus: 503 }, 4,
    (s, r) => ({ pass: !r.file && /No connection for 8 seconds/.test(r.text) && r.wall < 25 && s.stats.requests < 30, note: `${r.wall.toFixed(1)}s, ${s.stats.requests} requests` }),
    { FASTDL_GIVE_UP_SECS: '8' });
  await scenario('no-range server that always cuts off half way -> stops after a few restarts',
    { size: 2 * MB, perConnBps: 8 * MB, noRanges: true, dropOnceAt: MB, dropAlways: true }, 8,
    (s, r) => ({ pass: !r.file && /tried 11 times/.test(r.text) && r.wall < 40, note: `${r.wall.toFixed(1)}s, ${s.stats.requests} requests` }));
  await scenario('server that resets extra connections -> completes without hammering it', { size: 16 * MB, perConnBps: MB, maxConns: 2 }, 8,
    (s, r) => ({ pass: ok(s, r) && s.stats.resets < 20, note: `${r.wall.toFixed(1)}s, ${s.stats.resets} connections reset` }));

  console.log(failed ? `\n${failed} test(s) failed` : '\nAll engine tests passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
