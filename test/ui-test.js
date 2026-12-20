'use strict';
// Tests the list logic shared by fastdl's windows (app/ui/shared.js): the order of the list,
// queue places and the status-bar summary.
// Run: node test/ui-test.js
const { compareForList, queuePositions, queueText, progressSummary, sourcePage, isInProgress, typeOf, fmtBytes } = require('../app/ui/shared.js');

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!ok) failed++;
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The user's case: 1 download at a time from one site, ~100 files added in a row (oldest = lowest id).
const item = (id, status, added = 1000 + id) => ({ id, status, added });
const batch = [];
for (let id = 1; id <= 100; id++) batch.push(item(id, id < 4 ? 'completed' : id === 4 ? 'downloading' : 'queued'));
batch.push(item(101, 'paused'), item(102, 'failed'));

const order = [...batch].sort(compareForList).map(i => i.id);
check('the running download is at the top, not under 96 queued ones', order[0] === 4, `first: ${order[0]}`);
check('then the queue, in the order it will start (oldest first)', eq(order.slice(1, 97), Array.from({ length: 96 }, (_, n) => n + 5)));
check('then paused', order[97] === 101);
check('then failed (still unfinished)', order[98] === 102);
check('then finished, newest first', eq(order.slice(99), [3, 2, 1]));

// The user's report: everything else finished, one failed. "In progress" must still show it,
// and Retry must keep it there (failed -> queued -> downloading -> failed again).
const evening = [item(1, 'completed'), item(2, 'completed'), item(3, 'failed')];
check('a failed download stays in In progress', eq(evening.filter(isInProgress).map(i => i.id), [3]));
for (const st of ['queued', 'downloading', 'failed', 'paused']) {
  check(`... and stays there when it becomes ${st}`, isInProgress({ ...evening[2], status: st }));
}
check('... and leaves when it completes', !isInProgress({ ...evening[2], status: 'completed' }));
check('status bar mentions the failed one', progressSummary(evening) === '1 failed', progressSummary(evening));
const fails = [item(5, 'failed'), item(2, 'paused'), item(4, 'failed'), item(9, 'downloading')].sort(compareForList).map(i => i.id);
check('failed ones come after paused, oldest first', eq(fails, [9, 2, 4, 5]));

// Several running: oldest first, like the queue.
const running = [item(9, 'downloading'), item(7, 'downloading'), item(8, 'queued')].sort(compareForList).map(i => i.id);
check('several running downloads keep their start order', eq(running, [7, 9, 8]));

// Finished downloads sort by when they were added, not by id (ids can't go back in time, but be safe).
const finished = [item(1, 'completed', 500), item(2, 'completed', 300), item(3, 'completed', 400)].sort(compareForList).map(i => i.id);
check('finished downloads are newest first by time added', eq(finished, [1, 3, 2]));

// Queue places.
const pos = queuePositions(batch);
check('the next one to start is #1', pos.get(5) === 1 && queueText(1) === 'Queued · next');
check('places count only queued downloads', pos.get(100) === 96 && !pos.has(4) && !pos.has(101) && pos.size === 96);
check('queue text for later places', queueText(3) === 'Queued · #3');

// "In progress" view and the status bar.
check('In progress = everything not completed', batch.filter(isInProgress).length === 99);
check('status bar summary', progressSummary(batch) === '1 downloading · 96 queued · 1 paused · 1 failed', progressSummary(batch));
check('summary leaves out zeroes', progressSummary([item(1, 'queued')]) === '1 queued');
check('summary when idle', progressSummary([item(1, 'completed')]) === 'Nothing downloading');

// "Open source page" in the right-click menu.
const src = page => sourcePage({ page });
check('source: a full page', src('https://a.example/x').text === 'Open source page' && src('https://a.example/?p=5').text === 'Open source page');
check('source: only the site is known', src('https://a.example/').text === 'Open source site' && src('https://a.example/').known);
check('source: not known', !src(null).known && !src(undefined).known);

// Helpers moved into shared.js still behave.
check('file types', typeOf('Movie.MKV') === 'video' && typeOf('notes') === 'other');
check('byte formatting', fmtBytes(1536) === '1.50 KB' && fmtBytes(null) === '?');

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
