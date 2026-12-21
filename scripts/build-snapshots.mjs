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

async function fetchMod2Rows(supabase, versionId) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const result = await supabase.from('mod2_sites')
      .select('id,source_index,site_code,site_name,type_of_digit,site_grade,regional,uih_area,district,province,latitude,longitude,customers,node_equipment,owner,opex,remark')
      .eq('version_id', versionId).order('id').range(offset, offset + PAGE_SIZE - 1);
    if (result.error) throw result.error;
    rows.push(...(result.data || []));
    if (!result.data || result.data.length < PAGE_SIZE) return rows;
  }
}

const MOD2_FIELDS = ['site_code', 'site_name', 'type_of_digit', 'site_grade', 'regional', 'uih_area', 'district', 'province', 'latitude', 'longitude', 'customers', 'node_equipment', 'owner', 'opex', 'remark'];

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

function mod2Properties(row, audience) {
  const properties = {};
  for (const key of MOD2_FIELDS) {
    if (audience !== 'admin' && key === 'opex') continue;
    if (row[key] !== undefined && row[key] !== null) properties[key] = key === 'latitude' || key === 'longitude' || key === 'customers' ? Number(row[key]) : row[key];
  }
  if (row.extra_properties && typeof row.extra_properties === 'object') {
    properties.extra_properties = Object.fromEntries(Object.entries(row.extra_properties).filter(([key]) => audience === 'admin' || !/opex|total\s+opex/i.test(key)));
  }
  return properties;
}

function mod2SnapshotFrom(versionId, rows, audience) {
  const properties = rows.map(row => mod2Properties(row, audience));
  const keys = [...new Set(properties.flatMap(value => Object.keys(value)))].sort(codePointCompare);
  const keyIndex = new Map(keys.map((key, index) => [key, index]));
  const payloadRows = rows.map((row, index) => [Number(row.id), Number(row.source_index), row.site_code, row.site_name,
    Number(row.latitude), Number(row.longitude), Object.entries(properties[index]).map(([key, value]) => [keyIndex.get(key), value]).sort((a, b) => a[0] - b[0])]);
  return { schema: 1, kind: 'mod2', versionId, count: payloadRows.length, keys, rows: payloadRows };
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
  if (arg('--kind') === 'mod2') return selectMod2Versions(supabase);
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

async function selectMod2Versions(supabase) {
  const datasetId = arg('--dataset');
  let query = supabase.from('mod2_site_datasets').select('id,active_version_id').order('id');
  if (datasetId) { if (!UUID.test(datasetId)) fail('Invalid --dataset UUID'); query = query.eq('id', datasetId); }
  const datasets = await query; if (datasets.error) throw datasets.error;
  const versions = [];
  for (const dataset of datasets.data || []) {
    if (!dataset.active_version_id) continue;
    const fields = 'id,dataset_id,row_count,snapshot_path,snapshot_sha256,snapshot_bytes,snapshot_built_at,snapshot_admin_path,snapshot_admin_sha256,snapshot_admin_bytes,snapshot_admin_built_at';
    let result = await supabase.from('mod2_site_versions').select(fields).eq('id', dataset.active_version_id).single();
    if (result.error && result.error.code === '42703') result = await supabase.from('mod2_site_versions').select('id,dataset_id,row_count,snapshot_path,snapshot_sha256,snapshot_bytes,snapshot_built_at').eq('id', dataset.active_version_id).single();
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
      const put = await bucket.upload(path, bytes, { contentType: 'application/json', contentEncoding: 'gzip', upsert: true });
      if (put.error) throw put.error;
      const downloaded = await bucket.download(path); if (downloaded.error) throw downloaded.error;
      const downloadedBytes = Buffer.from(await downloaded.data.arrayBuffer());
      if (hash(downloadedBytes) !== sha) throw new Error('Uploaded snapshot hash verification failed');
      const updated = await supabase.from('managed_dataset_versions').update({ snapshot_path: path, snapshot_sha256: sha, snapshot_bytes: bytes.length, snapshot_built_at: new Date().toISOString() }).eq('id', version.id).is('snapshot_sha256', null).select('id');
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

async function processMod2Audience(supabase, item, expected, audience, outputDir, upload, verifyStored) {
  const { dataset, version } = item;
  const bytes = gzipSync(Buffer.from(canonical(expected), 'utf8'), { level: 6, mtime: 0 });
  const sha = hash(bytes);
  const path = `mod2/${dataset.id}/${version.id}/${audience}/${sha}.json.gz`;
  const local = resolve(outputDir, `${dataset.id}-${version.id}-${audience}-${sha}.json.gz`);
  await mkdir(outputDir, { recursive: true }); await writeFile(local, bytes);
  const prefix = audience === 'admin' ? 'snapshot_admin' : 'snapshot';
  let parityBytes = bytes;
  if (verifyStored) {
    const storedPath = version[`${prefix}_path`]; const storedSha = version[`${prefix}_sha256`];
    if (!storedPath || !storedSha) throw new Error(`parity unavailable: ${audience} snapshot metadata missing for ${version.id}`);
    const downloaded = await supabase.storage.from(BUCKET).download(storedPath);
    if (downloaded.error || !downloaded.data) throw new Error(`Unable to read stored ${audience} snapshot for ${version.id}`);
    parityBytes = Buffer.from(await downloaded.data.arrayBuffer());
    if (hash(parityBytes) !== storedSha) throw new Error(`parity mismatch: stored ${audience} SHA for ${version.id}`);
  }
  const actual = JSON.parse(gunzipSync(parityBytes).toString('utf8'));
  if (actual.schema !== 1 || actual.kind !== 'mod2' || actual.versionId !== version.id || actual.count !== expected.count || canonical(actual.keys) !== canonical(expected.keys) || canonical(actual.rows) !== canonical(expected.rows)) throw new Error(`parity mismatch: ${audience} snapshot for ${version.id}`);
  if (upload) {
    const bucket = supabase.storage.from(BUCKET);
    const storedSha = version[`${prefix}_sha256`];
    if (storedSha === sha && version[`${prefix}_path`]) {
      const existing = await bucket.download(version[`${prefix}_path`]);
      if (existing.error || !existing.data || hash(Buffer.from(await existing.data.arrayBuffer())) !== sha) throw new Error(`Stale ${audience} snapshot metadata for ${version.id}`);
    } else {
      const put = await bucket.upload(path, bytes, { contentType: 'application/json', contentEncoding: 'gzip', upsert: true });
      if (put.error) throw put.error;
      const downloaded = await bucket.download(path); if (downloaded.error || !downloaded.data) throw new Error(`Uploaded ${audience} snapshot cannot be read back`);
      if (hash(Buffer.from(await downloaded.data.arrayBuffer())) !== sha) throw new Error(`Uploaded ${audience} snapshot hash verification failed`);
      const values = audience === 'admin'
        ? { snapshot_admin_path: path, snapshot_admin_sha256: sha, snapshot_admin_bytes: bytes.length, snapshot_admin_built_at: new Date().toISOString() }
        : { snapshot_path: path, snapshot_sha256: sha, snapshot_bytes: bytes.length, snapshot_built_at: new Date().toISOString() };
      const updated = await supabase.from('mod2_site_versions').update(values).eq('id', version.id).is(`${prefix}_sha256`, null).select('id');
      if (updated.error) throw updated.error;
      if (!Array.isArray(updated.data) || updated.data.length !== 1) throw new Error(`CAS metadata update did not affect exactly one ${audience} version row`);
    }
  }
  return { datasetId: dataset.id, versionId: version.id, audience, count: expected.count, bytes: bytes.length, sha256: sha, parity: 'passed', file: local };
}

async function processMod2Version(supabase, item, outputDir, upload, verifyStored) {
  const rows = await fetchMod2Rows(supabase, item.version.id);
  const viewer = mod2SnapshotFrom(item.version.id, rows, 'viewer');
  const admin = mod2SnapshotFrom(item.version.id, rows, 'admin');
  console.log(JSON.stringify(await processMod2Audience(supabase, item, viewer, 'viewer', outputDir, upload, verifyStored)));
  console.log(JSON.stringify(await processMod2Audience(supabase, item, admin, 'admin', outputDir, upload, verifyStored)));
}
async function ensureSnapshotBucket(supabase) {
  const created = await supabase.storage.createBucket(BUCKET, { public: false });
  if (created.error && !/already exists/i.test(created.error.message || '')) throw created.error;
}

const modes = ['--dry-run', '--upload', '--verify'].filter(flag => process.argv.includes(flag));
if (modes.length !== 1) fail('Choose exactly one mode: --dry-run, --upload, or --verify');
const outputDir = arg('--out', resolve(root, '.snapshot-dry-run'));
const supabase = await makeClient();
const versions = await selectVersions(supabase);
if (!versions.length) fail('No active dataset versions matched the selector');
if (modes[0] === '--upload') await ensureSnapshotBucket(supabase);
for (const item of versions) {
  if (arg('--kind') === 'mod2') await processMod2Version(supabase, item, outputDir, modes[0] === '--upload', modes[0] === '--verify');
  else await processVersion(supabase, item, outputDir, modes[0] === '--upload', modes[0] === '--verify');
}
