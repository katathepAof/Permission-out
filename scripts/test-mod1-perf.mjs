import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';

const html = readFileSync(new URL('../Permission_Out.html', import.meta.url), 'utf8');
const start = html.indexOf('function haversineMeters(');
const end = html.indexOf("window.addEventListener('permission-theme-change'", start);
if (start < 0 || end < 0) throw new Error('geometry range not found');
const context = vm.createContext({ Math, console });
vm.runInContext(html.slice(start, end), context);
const files = readdirSync('D:/WebApp/po-qa-evidence/perf-and-ingest/phase1b-dry-run-pea-r1').filter(name => name.endsWith('.json.gz'));
function decode(file) {
  const snapshot = JSON.parse(gunzipSync(readFileSync('D:/WebApp/po-qa-evidence/perf-and-ingest/phase1b-dry-run-pea-r1/' + file)));
  return snapshot.rows.map(row => ({ coords: row[4]?.coordinates || [], ...Object.fromEntries((row[3] || []).map(([i, v]) => [snapshot.keys[i], v])) }));
}
const parseStarted = performance.now();
const datasets = files.map(decode);
console.log(`parse=${Math.round(performance.now() - parseStarted)}ms`);
console.log(JSON.stringify({ files: files.length, counts: datasets.map(lines => lines.length), total: datasets.reduce((n, lines) => n + lines.length, 0) }));
const all = datasets.flat();
const half = Math.ceil(all.length / 2);
const linesA = all.slice(0, half), linesB = all.slice(half);
const threshold = 20, interval = 5;
function timed(name, fn) { const t = performance.now(); const result = fn(); console.log(`${name}=${Math.round(performance.now() - t)}ms`); return result; }
const indexA = timed('indexA', () => context.buildSegmentIndex(linesA, Math.max(threshold * 1.5, 30)));
const indexB = timed('indexB', () => context.buildSegmentIndex(linesB, Math.max(threshold * 1.5, 30)));
function run(lines, other) { const out=[]; for (const line of lines) { const samples=context.sampleLine(line.coords, interval); const coverage=samples.map(s=>context.isWithinThreshold(s.coord,other,threshold)); let cur=null; const close=()=>{if(cur&&cur.coords.length>=2)out.push(cur);cur=null}; samples.forEach((s,i)=>{const st=coverage[i]?'same':'new';if(!cur)cur={status:st,coords:[s.coord]};else if(st===cur.status)cur.coords.push(s.coord);else{cur.coords.push(s.coord);close();cur={status:st,coords:[s.coord]}}});close(); } return out; }
timed('sampleA', () => linesA.reduce((n, line) => n + context.sampleLine(line.coords, interval).length, 0));
timed('sampleB', () => linesB.reduce((n, line) => n + context.sampleLine(line.coords, interval).length, 0));
timed('matchA', () => run(linesA,indexB));
timed('matchB', () => run(linesB,indexA));