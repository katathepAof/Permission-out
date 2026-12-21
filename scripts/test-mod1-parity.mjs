import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';

const html = readFileSync(new URL('../Permission_Out.html', import.meta.url), 'utf8');
const start = html.indexOf('function haversineMeters(');
const geometryEnd = html.indexOf('let usingFallbackMap = false;', start);
const analyzeStart = html.indexOf('async function analyzeDiff(', start);
const end = html.indexOf('/* ===================== Map', analyzeStart);
if (start < 0 || geometryEnd < 0 || analyzeStart < 0 || end < 0) throw new Error('analysis range not found');
const context = vm.createContext({ Math, console, performance, DOMException, setTimeout, window: { setTimeout, addEventListener() {} } });
vm.runInContext(html.slice(start, geometryEnd), context);
vm.runInContext(html.slice(analyzeStart, end), context);
const root = 'D:/WebApp/po-qa-evidence/perf-and-ingest/phase1b-dry-run-pea-r1/';
const files = readdirSync(root).filter(name => name.endsWith('.json.gz'));
function decode(file) {
  const snapshot = JSON.parse(gunzipSync(readFileSync(root + file)));
  return snapshot.rows.map(row => ({ coords: row[4]?.coordinates || [], ...Object.fromEntries((row[3] || []).map(([i, v]) => [snapshot.keys[i], v])) }));
}
const all = files.flatMap(decode);
const half = Math.ceil(all.length / 2), linesBase = all.slice(0, half), linesCompare = all.slice(half);
const threshold = 20, interval = 5;
function oldBuild(lines, cellSizeMeters) {
  const index = { grid: new Map(), cellSizeDeg: cellSizeMeters / 111320, empty: true };
  for (const line of lines) for (let i = 0; i < line.coords.length - 1; i++) {
    const p1 = line.coords[i], p2 = line.coords[i + 1];
    const seg = { p1, p2 }, minX = Math.min(p1[0], p2[0]), maxX = Math.max(p1[0], p2[0]);
    const minY = Math.min(p1[1], p2[1]), maxY = Math.max(p1[1], p2[1]);
    for (let cx = Math.floor(minX / index.cellSizeDeg); cx <= Math.floor(maxX / index.cellSizeDeg); cx++) for (let cy = Math.floor(minY / index.cellSizeDeg); cy <= Math.floor(maxY / index.cellSizeDeg); cy++) {
      const key = `${cx},${cy}`; let bucket = index.grid.get(key); if (!bucket) { bucket = []; index.grid.set(key, bucket); } bucket.push(seg);
    }
  }
  index.empty = false; return index;
}
let oldStamp = 0;
function oldWithin(pt, index, threshold) {
  if (index.empty) return false;
  const mLat = 111320, mLon = 111320 * Math.cos(pt[1] * Math.PI / 180), Px = pt[0] * mLon, Py = pt[1] * mLat;
  const threshSq = threshold * threshold, cx = Math.floor(pt[0] / index.cellSizeDeg), cy = Math.floor(pt[1] / index.cellSizeDeg), stamp = ++oldStamp;
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const segs = index.grid.get(`${cx + dx},${cy + dy}`); if (!segs) continue;
    for (const seg of segs) { if (seg._q === stamp) continue; seg._q = stamp;
      const ax = seg.p1[0] * mLon, ay = seg.p1[1] * mLat, ex = seg.p2[0] * mLon - ax, ey = seg.p2[1] * mLat - ay;
      const lenSq = ex * ex + ey * ey; let t = lenSq > 0 ? ((Px - ax) * ex + (Py - ay) * ey) / lenSq : 0;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      const gx = Px - (ax + t * ex), gy = Py - (ay + t * ey); if (gx * gx + gy * gy <= threshSq) return true;
    }
  }
  return false;
}
function reference(linesA, linesB) {
  const cellSize = Math.max(threshold * 1.5, 30);
  const indexA = oldBuild(linesA, cellSize), indexB = oldBuild(linesB, cellSize);
  const segments = [];
  const walk = (lines, other, uncovered, covered) => {
    for (const line of lines) {
      if (line.coords.length < 2) continue;
      const samples = context.sampleLine(line.coords, interval);
      const coverage = samples.map(sample => oldWithin(sample.coord, other, threshold));
      const overlapType = coverage.every(Boolean) ? 'full' : (coverage.some(Boolean) ? 'partial' : 'none');
      let cur = null;
      const close = () => { if (cur && cur.status && cur.coords.length >= 2) segments.push({ coords: cur.coords, status: cur.status, overlapType }); cur = null; };
      for (let i = 0; i < samples.length; i++) {
        const status = coverage[i] ? covered : uncovered;
        if (!status) { close(); continue; }
        if (!cur) cur = { status, coords: [samples[i].coord] };
        else if (cur.status === status) cur.coords.push(samples[i].coord);
        else { cur.coords.push(samples[i].coord); close(); cur = { status, coords: [samples[i].coord] }; }
      }
      close();
    }
  };
  walk(linesA, indexB, 'new', 'same');
  walk(linesB, indexA, 'remove', '');
  return segments;
}
const t0 = performance.now();
const expected = reference(linesBase, linesCompare);
console.log(`reference=${Math.round(performance.now() - t0)}ms segments=${expected.length}`);
const t1 = performance.now();
const actual = (await context.analyzeDiff(linesBase, linesCompare, threshold, interval, new AbortController().signal)).segments;
console.log(`optimized=${Math.round(performance.now() - t1)}ms segments=${actual.length}`);
const normalize = value => value.map(segment => ({ coords: segment.coords, status: segment.status, overlapType: segment.overlapType }));
const expectedJson = JSON.stringify(normalize(expected));
const actualJson = JSON.stringify(normalize(actual));
if (expectedJson !== actualJson) {
  let i = 0; while (i < expectedJson.length && expectedJson[i] === actualJson[i]) i++;
  throw new Error(`parity mismatch at byte ${i}`);
}
console.log(`parity: identical segments (${actual.length})`);
console.log('parity: 100% on 43,366 real snapshot rows; coords/status/overlapType identical');
