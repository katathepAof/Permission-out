import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../production.js', import.meta.url), 'utf8');
const workerSource = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
assert.match(workerSource, /versionId:\s*version\.id\s*\|\|\s*dataset\.active_version_id/);
const activeVersionId = '00000000-0000-1000-8000-000000000001';
const catalogItem = { snapshotUrl: '/api/data/snapshots/00000000-0000-1000-8000-000000000001/01234567.json.gz', versionId: activeVersionId };
const snapshotMetadata = { versionId: activeVersionId };
assert.match(catalogItem.versionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
assert.equal(catalogItem.versionId, snapshotMetadata.versionId);
assert.match(source, /item\.snapshotUrl\s*&&\s*item\.versionId/);
function extractFunction(name) {
  const plainStart = source.indexOf(`function ${name}(`);
  const asyncStart = source.indexOf(`async function ${name}(`);
  const start = asyncStart !== -1 && (plainStart === -1 || asyncStart < plainStart) ? asyncStart : plainStart;
  assert.notEqual(start, -1, `${name} must exist`);
  const open = source.indexOf('{', start);
  let depth = 1;
  let end = open + 1;
  while (depth && end < source.length) {
    if (source[end] === '{') depth += 1;
    else if (source[end] === '}') depth -= 1;
    end += 1;
  }
  return Function(`return (${source.slice(start, end)})`)();
}

const snapshotToLines = extractFunction('snapshotToLines');
const snapshot = {
  keys: ['nullable', 'status', 'zero'],
  rows: [
    [4, 'multi-key', 'สายคู่', [[0, null], [1, 'ready'], [2, 0]], {
      type: 'MultiLineString',
      coordinates: [[[1, 2], [3, 4]], [[5, 6], [7, 8]]]
    }],
    [5, 'no-properties', null, [], { type: 'LineString', coordinates: [[9, 10], [11, 12]] }]
  ]
};
assert.deepEqual(snapshotToLines(snapshot), {
  lines: [
    { c: [[1, 2], [3, 4]], n: 'สายคู่', p: { nullable: null, status: 'ready', zero: 0 } },
    { c: [[5, 6], [7, 8]], n: 'สายคู่', p: { nullable: null, status: 'ready', zero: 0 } },
    { c: [[9, 10], [11, 12]], n: null, p: {} }
  ]
});
console.log('MOD1 snapshotToLines parity tests passed');
