import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';

const root = resolve(import.meta.dirname, '..');
const BUCKET = 'permission-out-snapshots';
const PAGE_SIZE = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA = /^[a-f0-9]{64}$/;

function parseSecrets(text) {
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.+)$/);
    if (match) values[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return values;
}

function codePointCompare(a, b) {
  const aa = Array.from(a, c => c.codePointAt(0));
  const bb = Array.from(b, c => c.codePointAt(0));
  for (let i = 0; i < Math.min(aa.length, bb.length); i += 1) if (aa[i] !== bb[i]) return aa[i] - bb[i];
  return aa.length - bb.length;
}

function canonical(value) { return JSON.stringify(value); }
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function fail(message) { throw new Error(message); }
function arg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || fallback : fallback;
}

async function makeClient() {
  const keyFile = process.env.PO_KEYS_FILE || resolve(root, 'API_Key_Local.txt');
  const secrets = parseSecrets(await readFile(keyFile, 'utf8'));
  const url = secrets.SUPABASE_URL || secrets.NEXT_PUBLIC_SUPABASE_URL;
  const key = secrets.SUPABASE_SECRET_KEY || secrets.SUPABASE_SERVICE_ROLE_KEY || secrets.service_role;
  if (!url || !key) fail('Credential file must contain SUPABASE_URL and a server-side Supabase key');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}

async function fetchRows(supabase, versionId) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const result = await supabase.from('managed_dataset_features')
      .select('source_index,feature_key,name,properties,geometry')
      .eq('version_id', versionId).order('source_index').order('feature_key').range(offset, offset + PAGE_SIZE - 1);
    if (result.error) throw result.error;
    rows.push(...(result.data || []));
    if (!result.data || result.data.length < PAGE_SIZE) return rows;
  }
}

function snapshotFrom(versionId, rows) {
  const keys = [...new Set(rows.flatMap(row => Object.keys(row.properties || {})))].sort(codePointCompare);
  const keyIndex = new Map(keys.map((key, index) => [key, index]));
  const payloadRows = rows.map(row => [
    Number(row.source_index), row.feature_key, row.name,
    Object.entries(row.properties || {}).filter(([, value]) => value !== undefined)
      .map(([key, value]) => [keyIndex.get(key), value]).sort((a, b) => a[0] - b[0]),
    row.geometry
  ]);
  return { schema: 1, kind: 'mod1', versionId, count: payloadRows.length, keys, rows: payloadRows };
}

function compareParity(expected, actual) {
  if (actual?.schema !== 1 || actual?.kind !== 'mod1' || actual?.versionId !== expected.versionId) fail('parity mismatch: snapshot header');
  if (actual.count !== expected.count) fail(`parity mismatch: count expected ${expected.count}, got ${actual.count}`);
  const fields = ['keys', 'rows'];
  for (const field of fields) {
    if (canonical(actual[field]) !== canonical(expected[field])) {
      const expectedValue = expected[field]; const actualValue = actual[field];
      const max = Math.max(expectedValue.length, actualValue.length);
      for (let i = 0; i < max; i += 1) if (canonical(expectedValue[i]) !== canonical(actualValue[i])) {
        fail(`parity mismatch: ${field}[${i}] expected ${canonical(expectedValue[i])} got ${canonical(actualValue[i])}`);
      }
      fail(`parity mismatch: ${field}`);
    }
  }
}

async function selectVersions(supabase) {
  const datasetId = arg('--dataset'); const source = arg('--source');
  let query = supabase.from('managed_datasets').select('id,source,active_version_id').order('source').order('id');
  if (datasetId) { if (!UUID.test(datasetId)) fail('Invalid --dataset UUID'); query = query.eq('id', datasetId); }
  if (source) { if (!['pea', 'ufm'].includes(source)) fail('Invalid --source; expected pea or ufm'); query = query.eq('source', source); }
  const datasets = await query; if (datasets.error) throw datasets.error;
  const versions = [];
  for (const dataset of datasets.data || []) {
    if (!dataset.active_version_id) continue;
    const result = await supabase.from('managed_dataset_versions').select('id,dataset_id,status,version_no,snapshot_path,snapshot_sha256').eq('id', dataset.active_version_id).single();
    if (result.error) throw result.error;
    versions.push({ dataset, version: result.data });
  }
  return versions;
}

async function processVersion(supabase, item, outputDir, upload, verifyStored) {
  const { dataset, version } = item;
  const rows = await fetchRows(supabase, version.id);
  const expected = snapshotFrom(version.id, rows);
  const bytes = gzipSync(Buffer.from(canonical(expected), 'utf8'), { level: 6, mtime: 0 });
  const sha = hash(bytes); const path = `mod1/${dataset.id}/${version.id}/${sha}.json.gz`;
  const local = resolve(outputDir, `${dataset.id}-${version.id}-${sha}.json.gz`);
  await mkdir(outputDir, { recursive: true }); await writeFile(local, bytes);
  let parityBytes = bytes;
  if (verifyStored && (!version.snapshot_path || !version.snapshot_sha256)) {
    throw new Error(`parity unavailable: version ${version.id} has no stored snapshot metadata`);
  }
  if (verifyStored) {
    const downloaded = await supabase.storage.from(BUCKET).download(version.snapshot_path);
    if (downloaded.error || !downloaded.data) throw new Error(`Unable to read stored snapshot for ${version.id}`);
    parityBytes = Buffer.from(await downloaded.data.arrayBuffer());
    if (hash(parityBytes) !== version.snapshot_sha256) throw new Error(`parity mismatch: stored SHA for ${version.id}`);
  }
  compareParity(expected, JSON.parse(gunzipSync(parityBytes).toString('utf8')));
  if (upload) {
    const bucket = supabase.storage.from(BUCKET);
    if (version.snapshot_sha256 === sha) {
      if (!version.snapshot_path) throw new Error(`Stale snapshot metadata for ${version.id}: SHA matches but snapshot_path is missing; repair metadata before retrying`);
      const existing = await bucket.download(version.snapshot_path);
      if (existing.error || !existing.data) throw new Error(`Stale snapshot metadata for ${version.id}: expected object ${version.snapshot_path} is missing; repair metadata before retrying`);
      const existingBytes = Buffer.from(await existing.data.arrayBuffer());
      if (hash(existingBytes) !== sha) throw new Error(`Stale snapshot metadata for ${version.id}: ${version.snapshot_path} hash does not match ${sha}; repair metadata before retrying`);
    } else {
      const listed = await bucket.list('', { limit: 1 });
      if (listed.error && !/not found|does not exist/i.test(listed.error.message || '')) throw listed.error;
      if (listed.error) { const created = await supabase.storage.createBucket(BUCKET, { public: false }); if (created.error && !/already exists/i.test(created.error.message || '')) throw created.error; }
      const put = await bucket.upload(path, bytes, { contentType: 'application/json', contentEncoding: 'gzip', upsert: true });
      if (put.error) throw put.error;
      const downloaded = await bucket.download(path); if (downloaded.error) throw downloaded.error;
      const downloadedBytes = Buffer.from(await downloaded.data.arrayBuffer());
      if (hash(downloadedBytes) !== sha) throw new Error('Uploaded snapshot hash verification failed');
      const updated = await supabase.from('managed_dataset_versions').update({ snapshot_path: path, snapshot_sha256: sha, snapshot_bytes: bytes.length, snapshot_built_at: new Date().toISOString() }).eq('id', version.id).eq('snapshot_sha256', null).select('id');
      if (updated.error) throw updated.error;
      if (!Array.isArray(updated.data) || updated.data.length !== 1) {
        const current = await supabase.from('managed_dataset_versions').select('snapshot_path,snapshot_sha256').eq('id', version.id).single();
        if (current.error) throw current.error;
        if (current.data?.snapshot_sha256 === sha && current.data.snapshot_path) {
          const raced = await bucket.download(current.data.snapshot_path);
          if (!raced.error && raced.data && hash(Buffer.from(await raced.data.arrayBuffer())) === sha) {
            console.warn(`Metadata update lost a race for ${version.id}; another writer published the verified snapshot`);
          } else {
            throw new Error(`Stale snapshot metadata for ${version.id}: metadata update matched ${updated.data?.length || 0} rows and the published object failed hash verification; repair metadata before retrying`);
          }
        } else {
          throw new Error(`Stale snapshot metadata for ${version.id}: metadata update matched ${updated.data?.length || 0} rows; reconcile snapshot_path/snapshot_sha256 before retrying`);
        }
      }
    }
  }
  console.log(JSON.stringify({ datasetId: dataset.id, versionId: version.id, count: rows.length, bytes: bytes.length, sha256: sha, parity: 'passed', file: local }));
}

const modes = ['--dry-run', '--upload', '--verify'].filter(flag => process.argv.includes(flag));
if (modes.length !== 1) fail('Choose exactly one mode: --dry-run, --upload, or --verify');
const outputDir = arg('--out', resolve(root, '.snapshot-dry-run'));
const supabase = await makeClient();
const versions = await selectVersions(supabase);
if (!versions.length) fail('No active dataset versions matched the selector');
for (const item of versions) await processVersion(supabase, item, outputDir, modes[0] === '--upload', modes[0] === '--verify');
