'use strict';
// Local test server that behaves like a real download server:
// supports Range requests, caps speed PER CONNECTION, and can randomly drop connections.
// It can also play a bad network or a difficult server:
//   resetFirst: reset the first N connections (a network hiccup as the download starts)
//   outageAt/outageFor: ms after the first request, reset every connection for outageFor ms
//   outageStatus: during the outage, answer new requests with this status instead of resetting them
//   noRanges: ignore Range (single connection, can't resume); dropOnceAt: then cut once after that many bytes
//   dropAlways: (with dropOnceAt) cut every transfer there, not just the first
//   fixedStatus: answer everything with this HTTP status
//   busyFirst: answer the first N requests "503 busy, retry in 1 s"
//   maxConns: reset connections beyond this many at once (instead of refusing them politely)
const http = require('http');
const crypto = require('crypto');

function startServer({ size = 40 * 1024 * 1024, perConnBps = 2 * 1024 * 1024, dropRate = 0, wrongRange = false,
  resetFirst = 0, outageAt = 0, outageFor = 0, noRanges = false, dropOnceAt = 0, fixedStatus = 0, busyFirst = 0, outageStatus = 0, dropAlways = false, maxConns = 0 } = {}) {
  const data = crypto.randomBytes(size);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const stats = { requests: 0, resets: 0 };
  let t0 = 0, active = 0, droppedOnce = false;
  const down = () => outageFor > 0 && t0 > 0 && Date.now() - t0 >= outageAt && Date.now() - t0 < outageAt + outageFor;

  const server = http.createServer((req, res) => {
    stats.requests++;
    if (!t0) t0 = Date.now();
    if (outageStatus && down()) { res.writeHead(outageStatus, { 'Retry-After': '1' }); return res.end(); }
    if (stats.requests <= resetFirst || down() || (maxConns && active >= maxConns)) { stats.resets++; return req.socket.destroy(); }
    if (fixedStatus) { res.writeHead(fixedStatus); return res.end(); }
    if (stats.requests <= resetFirst + busyFirst) { res.writeHead(503, { 'Retry-After': '1' }); return res.end(); }
    active++;
    res.on('close', () => active--);
    let start = 0, end = size - 1, status = 200;
    const m = noRanges ? null : /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (start >= size) { res.writeHead(416); return res.end(); }
      status = 206;
    }
    const headers = { 'Content-Length': end - start + 1, 'Content-Type': 'application/octet-stream' };
    if (!noRanges) headers['Accept-Ranges'] = 'bytes';
    // wrongRange: a broken server/proxy that always sends the start of the file.
    if (wrongRange && status === 206 && start > 0) { end -= start; start = 0; headers['Content-Length'] = end + 1; }
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);

    // Send in 64KB chunks at a fixed rate for this connection.
    const chunk = 64 * 1024;
    const interval = (chunk / perConnBps) * 1000;
    let pos = start;
    const timer = setInterval(() => {
      if (dropRate && Math.random() < dropRate) { clearInterval(timer); return res.destroy(); }
      if (down()) { clearInterval(timer); stats.resets++; return res.destroy(); }
      if (dropOnceAt && (dropAlways || !droppedOnce) && pos >= dropOnceAt) { droppedOnce = true; clearInterval(timer); return res.destroy(); }
      const next = Math.min(pos + chunk, end + 1);
      res.write(data.subarray(pos, next));
      pos = next;
      if (pos > end) { clearInterval(timer); res.end(); }
    }, interval);
    res.on('close', () => clearInterval(timer));
  });

  return new Promise(resolve => server.listen(0, () => resolve({
    url: `http://127.0.0.1:${server.address().port}/testfile.bin`, sha256, size, stats, close: () => { server.closeAllConnections(); server.close(); },
  })));
}

module.exports = { startServer };

if (require.main === module) {
  startServer().then(s => console.log(`Serving ${s.url}  sha256=${s.sha256}`));
}
