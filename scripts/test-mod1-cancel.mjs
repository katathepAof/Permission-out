import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';

const html = readFileSync(new URL('../Permission_Out.html', import.meta.url), 'utf8');
const start = html.indexOf('function haversineMeters(');
const geometryEnd = html.indexOf('let usingFallbackMap = false;', start);
const analyzeStart = html.indexOf('async function analyzeDiff(', start);
const end = html.indexOf('/* ===================== Map', analyzeStart);
if (start < 0 || geometryEnd < 0 || analyzeStart < 0 || end < 0) throw new Error('analysis range not found');
const context = vm.createContext({
  Math, console, performance, DOMException, setTimeout,
  window: { setTimeout, addEventListener() {} }
});
vm.runInContext(html.slice(start, geometryEnd), context);
vm.runInContext(html.slice(analyzeStart, end), context);

const point = (i, offset = 0) => [100 + i * 0.0001, 13 + offset];
const line = (count, offset = 0) => ({ coords: Array.from({ length: count }, (_, i) => point(i, offset)), name: 'fixture' });
const elapsed = (startTime) => Math.round(performance.now() - startTime);

async function abortAfter(label, operation, delay = 20) {
  const controller = new AbortController();
  const started = performance.now();
  const timer = setTimeout(() => controller.abort(), delay);
  let aborted = false;
  try {
    await operation(controller.signal);
  } catch (error) {
    aborted = error?.name === 'AbortError';
    if (!aborted) throw error;
  } finally {
    clearTimeout(timer);
  }
  if (!aborted) throw new Error(`${label}: operation completed before abort`);
  const ms = elapsed(started);
  if (ms > 1000) throw new Error(`${label}: abort took ${ms}ms`);
  console.log(`${label}: AbortError in ${ms}ms`);
}

const dense = line(250000);
await abortAfter('index-base', signal => context.buildSegmentIndexCooperative([dense], 30, signal, { lastYield: performance.now() }));
await abortAfter('index-compare', signal => context.buildSegmentIndexCooperative([dense], 30, signal, { lastYield: performance.now() }));

const sampleCoords = dense.coords;
await abortAfter('sampling', signal => context.sampleLineCooperative(sampleCoords, 0.01, signal, { lastYield: performance.now() }));

// Regression: abort immediately after the final matching yield must prevent a result.
const finalYieldController = new AbortController();
const originalWindowSetTimeout = context.window.setTimeout;
context.window.setTimeout = (callback, delay) => originalWindowSetTimeout(() => {
  finalYieldController.abort();
  callback();
}, delay);
let finalYieldResult;
let finalYieldError;
try {
  finalYieldResult = await context.analyzeDiff([line(250000)], [], 20, 5, finalYieldController.signal);
} catch (error) {
  finalYieldError = error;
} finally {
  context.window.setTimeout = originalWindowSetTimeout;
}
if (finalYieldError?.name !== 'AbortError') throw finalYieldError || new Error('final-matching-yield: expected AbortError');
if (finalYieldResult !== undefined) throw new Error('final-matching-yield: returned a result after abort');
console.log('matching: AbortError after final yield');
console.log('final-matching-yield: AbortError with no result');

function reference(linesBase, linesCompare, threshold, interval) {
  const cellSize = Math.max(threshold * 1.5, 30);
  const indexBase = context.buildSegmentIndex(linesBase, cellSize);
  const indexCompare = context.buildSegmentIndex(linesCompare, cellSize);
  const segments = [];
  const walk = (lines, other, uncovered, covered) => {
    for (const current of lines) {
      const samples = context.sampleLine(current.coords, interval);
      const coverage = samples.map(sample => context.isWithinThreshold(sample.coord, other, threshold));
      const overlapType = coverage.filter(Boolean).length === 0 ? 'none'
        : coverage.every(Boolean) ? 'full' : 'partial';
      let currentSegment = null;
      const close = () => {
        if (currentSegment && currentSegment.status && currentSegment.coords.length >= 2) {
          segments.push({ coords: currentSegment.coords, status: currentSegment.status, overlapType });
        }
        currentSegment = null;
      };
      samples.forEach((sample, index) => {
        const status = coverage[index] ? covered : uncovered;
        if (!status) return close();
        if (!currentSegment) currentSegment = { status, coords: [sample.coord] };
        else if (currentSegment.status === status) currentSegment.coords.push(sample.coord);
        else { currentSegment.coords.push(sample.coord); close(); currentSegment = { status, coords: [sample.coord] }; }
      });
      close();
    }
  };
  walk(linesBase, indexCompare, 'new', 'same');
  walk(linesCompare, indexBase, 'remove', '');
  return segments.map(segment => ({ coords: segment.coords, status: segment.status, overlapType: segment.overlapType }));
}

const parityBase = [line(10), line(10, 0.01)];
const parityCompare = [line(10), line(10, 0.02)];
const expected = reference(parityBase, parityCompare, 20, 5);
const actual = (await context.analyzeDiff(parityBase, parityCompare, 20, 5, new AbortController().signal)).segments
  .map(segment => ({ coords: segment.coords, status: segment.status, overlapType: segment.overlapType }));
if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('parity mismatch');
console.log(`parity: identical segments (${actual.length})`);
console.log('cooperative cancel coverage: index, sampling, matching');
