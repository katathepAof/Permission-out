import worker from '../src/worker.js';

const env = {
  SUPABASE_URL: 'https://example-project.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  ASSETS: { fetch: async request => new URL(request.url).pathname === '/'
    ? new Response('<html><body><script src="bootstrap.js"></script></body></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    : new Response('asset-ok') }
};

const configResponse = await worker.fetch(new Request('https://example.com/bootstrap.js'), env);
const configBody = await configResponse.text();
if (!configBody.includes(env.SUPABASE_URL) || configResponse.headers.get('Cache-Control') !== 'no-store, no-cache, must-revalidate') {
  throw new Error('Runtime app config test failed');
}

const healthResponse = await worker.fetch(new Request('https://example.com/api/health'), env);
const health = await healthResponse.json();
if (healthResponse.status !== 200 || !health.supabaseConfigured || health.adminApiConfigured) throw new Error('Configured health check failed');

const missingHealth = await worker.fetch(new Request('https://example.com/api/health'), { ASSETS: env.ASSETS });
if (missingHealth.status !== 503) throw new Error('Missing-config health check failed');

const htmlResponse = await worker.fetch(new Request('https://example.com/'), env);
const html = await htmlResponse.text();
if (!html.includes(env.SUPABASE_URL) || html.includes('src="bootstrap.js"')) throw new Error('HTML runtime config injection failed');

const loginResponse = await worker.fetch(new Request('https://example.com/login/'), {
  ...env,
  ASSETS: {
    fetch: async () => new Response('<html><body><script src="/bootstrap.js"></script></body></html>', {
      headers: { 'Content-Type': 'text/html; charset=utf-8' }
    })
  }
});
const loginHtml = await loginResponse.text();
if (!loginHtml.includes(env.SUPABASE_URL) || loginHtml.includes('src="/bootstrap.js"')) {
  throw new Error('Central login runtime config injection failed');
}

const assetResponse = await worker.fetch(new Request('https://example.com/production.js'), env);
if (await assetResponse.text() !== 'asset-ok') throw new Error('Static asset fallback test failed');

const missingAdminSecret = await worker.fetch(new Request('https://example.com/api/admin/users'), env);
const missingAdminBody = await missingAdminSecret.json();
if (missingAdminSecret.status !== 503 || missingAdminBody.error?.code !== 'admin_not_configured') {
  throw new Error('Missing admin secret guard failed');
}

const protectedAdmin = await worker.fetch(new Request('https://example.com/api/admin/users'), {
  ...env,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test'
});
const protectedAdminBody = await protectedAdmin.json();
if (protectedAdmin.status !== 401 || protectedAdminBody.error?.code !== 'unauthorized') {
  throw new Error('Admin authentication guard failed');
}

const protectedApprovalQueue = await worker.fetch(new Request('https://example.com/api/admin/user-requests'), {
  ...env,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test'
});
const protectedApprovalQueueBody = await protectedApprovalQueue.json();
if (protectedApprovalQueue.status !== 401 || protectedApprovalQueueBody.error?.code !== 'unauthorized') {
  throw new Error('User approval queue authentication guard failed');
}

const protectedData = await worker.fetch(new Request('https://example.com/api/data/catalog?source=pea'), {
  ...env,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test'
});
const protectedDataBody = await protectedData.json();
if (protectedData.status !== 401 || protectedDataBody.error?.code !== 'unauthorized') {
  throw new Error('Dataset authentication guard failed');
}

const protectedAsset = await worker.fetch(new Request('https://example.com/api/data/assets/pea-area/v1/manifest.json'), {
  ...env,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test'
});
const protectedAssetBody = await protectedAsset.json();
if (protectedAsset.status !== 401 || protectedAssetBody.error?.code !== 'unauthorized') {
  throw new Error('Private MOD 1 asset authentication guard failed');
}

const protectedSnapshot = await worker.fetch(new Request('https://example.com/api/data/snapshots/00000000-0000-1000-8000-000000000001/01234567.json.gz'), {
  ...env,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test'
});
const protectedSnapshotBody = await protectedSnapshot.json();
if (protectedSnapshot.status !== 401 || protectedSnapshotBody.error?.code !== 'unauthorized') {
  throw new Error('Snapshot authentication guard failed');
}

const invalidSnapshotSha = await worker.fetch(new Request('https://example.com/api/data/snapshots/not-a-uuid/not-a-sha.json.gz'), {
  ...env,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test',
  SUPABASE_URL: env.SUPABASE_URL
});
if (invalidSnapshotSha.status !== 401) throw new Error('Snapshot auth must precede identifier validation');

const protectedFormula = await worker.fetch(new Request('https://example.com/api/data/billing-formula?code=permission_fee'), {
  ...env,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test'
});
const protectedFormulaBody = await protectedFormula.json();
if (protectedFormula.status !== 401 || protectedFormulaBody.error?.code !== 'unauthorized') {
  throw new Error('Billing formula authentication guard failed');
}

const protectedMod2 = await worker.fetch(new Request('https://example.com/api/mod2/sites'), {
  ...env,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test'
});
const protectedMod2Body = await protectedMod2.json();
if (protectedMod2.status !== 401 || protectedMod2Body.error?.code !== 'unauthorized') {
  throw new Error('MOD 2 authentication guard failed');
}

const protectedUpload = await worker.fetch(new Request('https://example.com/api/admin/data/uploads', { method: 'POST' }), {
  ...env,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test'
});
const protectedUploadBody = await protectedUpload.json();
if (protectedUpload.status !== 401 || protectedUploadBody.error?.code !== 'unauthorized') {
  throw new Error('Dataset Admin guard failed');
}

console.log('Worker runtime tests passed');

const commentId = '1';
const writes = [];
const actors = {
  'non-owner': { id: '00000000-0000-0000-0000-000000000002', role: 'user' },
  owner: { id: '00000000-0000-0000-0000-000000000001', role: 'user' },
  admin: { id: '00000000-0000-0000-0000-000000000003', role: 'admin' }
};
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  const token = new Headers(init.headers).get('Authorization')?.replace('Bearer ', '') || '';
  const actor = actors[token] || actors['non-owner'];
  if (url.pathname === '/auth/v1/user') return Response.json({ id: actor.id, app_metadata: { permission_out_role: actor.role } });
  if (url.pathname === '/rest/v1/profiles') return Response.json([{
    id: actor.id, role: actor.role, is_active: true, permissions: { mod2: { view: true, update: true } }
  }]);
  if (url.pathname === '/rest/v1/mod2_site_comments') {
    const missing = url.search.includes('999');
    if (init.method === 'PATCH' || init.method === 'DELETE') writes.push({ method: init.method, actor: actor.id });
    if (missing) return Response.json([]);
    if (init.method === 'PATCH') return Response.json([{ id: commentId, body: 'updated' }]);
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json([{ id: 1, site_id: 10, author_id: actors.owner.id, body: 'old' }]);
  }
  if (url.pathname === '/rest/v1/mod2_sites') return Response.json([{ id: 10, version_id: 1 }]);
  if (url.pathname === '/rest/v1/mod2_site_datasets') return Response.json([{ id: 1, active_version_id: 1 }]);
  if (url.pathname === '/rest/v1/managed_dataset_versions') return Response.json([{
    id: '00000000-0000-1000-8000-000000000001', dataset_id: '00000000-0000-1000-8000-000000000002',
    status: 'published', snapshot_path: 'mod1/test/version.json.gz',
    snapshot_sha256: '01234567' + 'a'.repeat(56), snapshot_bytes: 4, snapshot_built_at: '2026-01-01T00:00:00Z'
  }]);
  if (url.pathname === '/rest/v1/managed_datasets') return Response.json([{
    id: '00000000-0000-1000-8000-000000000002', active_version_id: '00000000-0000-1000-8000-000000000001'
  }]);
  if (url.pathname === '/storage/v1/object/permission-out-snapshots/mod1/test/version.json.gz') {
    return new Response(new Uint8Array([31, 139, 8, 0]), { headers: { 'Content-Type': 'application/octet-stream' } });
  }
  throw new Error(`Unexpected Supabase stub request: ${url}`);
};
const commentEnv = { ...env, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test' };
const snapshotHeaders = { Authorization: 'Bearer admin', 'Accept-Encoding': 'gzip' };
const snapshotUrl = 'https://example.com/api/data/snapshots/00000000-0000-1000-8000-000000000001/01234567.json.gz';
const fullSnapshotEtag = `"${'01234567' + 'a'.repeat(56)}"`;
const snapshotResponse = await worker.fetch(new Request(snapshotUrl, { headers: snapshotHeaders }), commentEnv);
if (snapshotResponse.status !== 200
  || snapshotResponse.headers.get('Content-Type') !== 'application/octet-stream'
  || snapshotResponse.headers.has('Content-Encoding')
  || snapshotResponse.headers.get('ETag') !== fullSnapshotEtag
  || snapshotResponse.headers.get('Content-Length') !== '4'
  || snapshotResponse.headers.get('Cache-Control') !== 'private, max-age=31536000, immutable'
  || snapshotResponse.headers.get('X-Content-Type-Options') !== 'nosniff') {
  throw new Error('Snapshot binary response headers failed');
}
const snapshot304 = await worker.fetch(new Request(snapshotUrl, {
  headers: { ...snapshotHeaders, 'If-None-Match': fullSnapshotEtag }
}), commentEnv);
if (snapshot304.status !== 304 || snapshot304.headers.has('Content-Encoding')) throw new Error('Snapshot 304 headers failed');
const snapshotHead = await worker.fetch(new Request(snapshotUrl, { method: 'HEAD', headers: snapshotHeaders }), commentEnv);
if (snapshotHead.status !== 200 || snapshotHead.body !== null || snapshotHead.headers.get('Content-Length') !== '4') {
  throw new Error('Snapshot HEAD response failed');
}
console.log('Snapshot binary/ETag/304/HEAD tests passed');

async function commentRequest(token, method, id = commentId) {
  const response = await worker.fetch(new Request(`https://example.com/api/mod2/comments/${id}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: method === 'PATCH' ? JSON.stringify({ body: 'updated' }) : undefined
  }), commentEnv);
  return response;
}
const beforeDeniedWrites = writes.length;
for (const method of ['PATCH', 'DELETE']) {
  const response = await commentRequest('non-owner', method);
  if (response.status !== 403) throw new Error(`Non-owner ${method} was not denied`);
}
if (writes.length !== beforeDeniedWrites) throw new Error('Non-owner comment request wrote data');
for (const token of ['owner', 'admin']) {
  const response = await commentRequest(token, 'PATCH');
  if (response.status !== 200) throw new Error(`${token} comment update failed: ${response.status} ${await response.text()}`);
}
const missing = await commentRequest('admin', 'PATCH', '999');
if (missing.status !== 404) throw new Error('Missing comment did not return 404');
console.log('MOD2 comment ownership tests passed');

// --- MOD 2 upload resume contract with simulated Supabase/Storage (no network, no credentials) ---
{
  const originalUploadFetch = globalThis.fetch;
  let signedCount = 0;
  let deleteCount = 0;
  let signFails = false;
  let afterStorageRead;
  let stored = 'missing';
  const storedBytes = new Uint8Array(2048);
  const fixtureSha = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', storedBytes)), x => x.toString(16).padStart(2, '0')).join('');
  let importCount = 0;
  const mod2Versions = [];
  const mod2Sites = new Map(); // versionId -> Map<siteCode, site>
  const uid = '00000000-0000-4000-8000-000000000001';
  const otherUid = '00000000-0000-4000-8000-000000000002';
  const datasetId = '00000000-0000-4000-8000-000000000003';
  const actors = { owner: { id: uid }, other: { id: otherUid } };
  const eq = (value) => String(value ?? '').replace(/^eq\./, '');

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const headers = init.headers ? new Headers(init.headers) : new Headers();
    const token = headers.get('Authorization')?.replace(/^Bearer\s+/i, '') || '';
    const accept = headers.get('accept') || '';
    const actor = actors[token] || actors.owner;
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;

    if (url.pathname === '/auth/v1/user') {
      return Response.json({ user: { id: actor.id, app_metadata: { permission_out_role: 'user', permission_out_active: true } } });
    }
    if (url.pathname === '/rest/v1/profiles') {
      return Response.json([{ id: actor.id, role: 'user', is_active: true, permissions: { mod2: { view: true, update: true } } }]);
    }
    if (url.pathname === '/rest/v1/mod2_site_datasets') {
      return Response.json([{ id: datasetId, code: 'site-facility-2026', active_version_id: null }]);
    }
    if (url.pathname === '/rest/v1/mod2_site_versions') {
      if (method === 'DELETE') {
        const before = mod2Versions.length;
        const wantId = eq(url.searchParams.get('id'));
        const wantUploadedBy = eq(url.searchParams.get('uploaded_by'));
        const wantStatus = eq(url.searchParams.get('status'));
        mod2Versions.splice(0, mod2Versions.length, ...mod2Versions.filter(v => !(v.id === wantId && v.uploaded_by === wantUploadedBy && v.status === wantStatus)));
        deleteCount += before - mod2Versions.length;
        return Response.json([]);
      }
      if (method === 'POST') {
        const row = { id: '00000000-0000-4000-8000-' + String(mod2Versions.length + 1).padStart(12, '0'), dataset_id: body.dataset_id,
          version_no: body.version_no, status: 'staging', raw_path: body.raw_path, raw_sha256: body.raw_sha256,
          raw_size: body.raw_size, uploaded_by: body.uploaded_by, row_count: 0, new_count: 0, updated_count: 0, removed_count: 0,
          unchanged_count: 0, error_message: '', created_at: new Date().toISOString() };
        mod2Versions.push(row);
        return Response.json(accept.includes('object+json') ? row : [row], { status: 201 });
      }
      const wantSha = eq(url.searchParams.get('raw_sha256')) || null;
      const wantDataset = eq(url.searchParams.get('dataset_id'));
      const wantId = eq(url.searchParams.get('id'));
      const matching = mod2Versions.filter(v => (!wantDataset || v.dataset_id === wantDataset) &&
        (!wantSha || v.raw_sha256 === wantSha) && (!wantId || v.id === wantId));
      if (url.searchParams.get('limit') === '1') matching.sort((a, b) => b.version_no - a.version_no).splice(1);
      return Response.json(matching);
    }
    if (url.pathname === '/rest/v1/mod2_site_audit') return Response.json({}, { status: 201 });
    if (method === 'GET' && url.pathname.startsWith('/storage/v1/object/permission-out-mod2-data/')) {
      afterStorageRead?.();
      if (stored === 'missing') return Response.json({ statusCode: '404', error: 'not_found', message: 'Object not found' }, { status: 400 });
      if (stored === 'named-missing') return Response.json({ code: 'NoSuchKey', message: 'The specified key does not exist.' }, { status: 404 });
      if (stored === 'uncertain') return Response.json({ message: 'Invalid request' }, { status: 400 });
      if (stored === 'bucket-missing') return Response.json({ statusCode: '404', message: 'Bucket not found' }, { status: 400 });
      if (stored === 'offline') throw new TypeError('fixture storage unavailable');
      if (stored === 'wrong-size') return new Response(storedBytes.subarray(1));
      return new Response(stored === 'wrong-digest' ? new Uint8Array(2048).fill(1) : storedBytes);
    }
    if (url.pathname.startsWith('/storage/v1/object/upload/sign/')) {
      if (headers.has('x-upsert')) throw new Error('must not request upsert');
      if (signFails) return Response.json({ error: { message: 'storage failure' } }, { status: 500 });
      const path = url.pathname.replace(/^\/storage\/v1\/object\/upload\/sign\//, '');
      signedCount += 1;
      return Response.json({ url: `/object/upload/sign/permission-out-mod2-data/${path}?token=fake-token-${signedCount}`, path, error: null });
    }
    if (url.pathname === '/rest/v1/rpc/import_mod2_total_sites') {
      const sites = body.p_sites || [];
      let set = mod2Sites.get(body.p_version_id);
      if (!set) { set = new Map(); mod2Sites.set(body.p_version_id, set); }
      for (const site of sites) set.set(site.site_code, site);
      importCount += sites.length;
      return Response.json(sites.length);
    }
    if (url.pathname === '/rest/v1/rpc/finalize_mod2_site_version') {
      const version = mod2Versions.find(v => v.id === body.p_version_id);
      const set = mod2Sites.get(body.p_version_id);
      version.status = 'ready';
      version.row_count = set ? set.size : 0;
      version.new_count = set ? set.size : 0;
      return Response.json(version);
    }
    if (url.pathname === '/rest/v1/rpc/publish_mod2_site_version') {
      const version = mod2Versions.find(v => v.id === body.p_version_id);
      version.status = 'active';
      version.published_at = new Date().toISOString();
      return Response.json(version);
    }
    throw new Error('Unexpected upload stub request: ' + method + ' ' + url.pathname);
  };

  try {
    const uploadEnv = { ...env, SUPABASE_URL: 'https://fixture-upload.invalid', SUPABASE_PUBLISHABLE_KEY: 'anon-test', SUPABASE_SERVICE_ROLE_KEY: 'service-role-test' };
    const baseBody = (fileName = 'fixture.xlsx', size = 2048, sha256 = 'b'.repeat(64)) => JSON.stringify({ fileName, size, sha256 });
    const upload = (fileName = 'fixture.xlsx', size = 2048, sha256 = 'b'.repeat(64), token = 'owner') => worker.fetch(
      new Request('https://app-fixture.invalid/api/admin/mod2/uploads', {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: baseBody(fileName, size, sha256)
      }), uploadEnv);
    const mod2Request = (path, body, token = 'owner') => worker.fetch(new Request('https://app-fixture.invalid' + path, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body)
    }), uploadEnv);

    // 1. Fresh upload creates one Staging version and issues one signed URL.
    let res = await upload(); let body = await res.json();
    if (res.status !== 201 || !body.version?.id || body.version.status !== 'staging' || !body.upload?.token) {
      throw new Error('fresh upload failed: ' + res.status + ' ' + JSON.stringify(body));
    }
    const firstVersionId = body.version.id;
    if (mod2Versions.length !== 1 || signedCount !== 1) throw new Error('fresh upload must create one version and one signed URL');

    // 2. Same owner + same dataset + same hash + same size + Staging → resume: 201, same version, no new row, no deletion, fresh signed URL.
    res = await upload('fixture.xlsx', 2048, 'b'.repeat(64), 'owner'); body = await res.json();
    if (res.status !== 201) throw new Error('resume must be 201, got ' + res.status);
    if (body.version.id !== firstVersionId) throw new Error('resume must return the same version id');
    if (body.version.status !== 'staging') throw new Error('resumed version must remain Staging');
    if (mod2Versions.length !== 1) throw new Error('resume must not create a new version');
    if (deleteCount !== 0) throw new Error('resume must not delete the staging row');
    if (signedCount !== 2) throw new Error('resume must issue a fresh signed URL for the same path');

    // 3. Different owner, identical file → still rejected (no privilege bypass on resume).
    res = await upload('fixture.xlsx', 2048, 'b'.repeat(64), 'other');
    if (res.status !== 409) throw new Error('different owner duplicate must be 409, got ' + res.status);

    // 4. Same hash but different size → rejected (hash alone is not enough evidence).
    res = await upload('fixture.xlsx', 9999, 'b'.repeat(64), 'owner');
    if (res.status !== 409) throw new Error('size mismatch duplicate must be 409');

    // 5. Storage failure on resume keeps the Staging row retryable; recovery succeeds afterward.
    signFails = true;
    res = await upload('fixture.xlsx', 2048, 'b'.repeat(64), 'owner');
    if (res.status !== 500) throw new Error('storage failure on resume must surface as 500, got ' + res.status);
    if (mod2Versions.length !== 1 || mod2Versions[0].status !== 'staging') throw new Error('failed resume must keep the Staging row');
    signFails = false;
    res = await upload('fixture.xlsx', 2048, 'b'.repeat(64), 'owner'); body = await res.json();
    if (res.status !== 201 || body.version.id !== firstVersionId) throw new Error('resume after storage recovery must succeed');
    if (mod2Versions.length !== 1 || deleteCount !== 0) throw new Error('recovered resume must not add or delete rows');

    // 6. Ready version of the same file stays blocked; publishing stays explicit (never automatic on resume).
    res = await mod2Request('/api/admin/mod2/versions/' + encodeURIComponent(firstVersionId) + '/complete', { p_version_id: firstVersionId, p_actor_id: uid });
    if (res.status !== 200) throw new Error('complete failed: ' + res.status);
    res = await upload('fixture.xlsx', 2048, 'b'.repeat(64), 'owner');
    if (res.status !== 409) throw new Error('ready duplicate must be 409');
    res = await mod2Request('/api/admin/mod2/versions/' + encodeURIComponent(firstVersionId) + '/publish', { p_version_id: firstVersionId, p_actor_id: uid });
    if (res.status !== 200) throw new Error('publish failed: ' + res.status);
    res = await upload('fixture.xlsx', 2048, 'b'.repeat(64), 'owner');
    if (res.status !== 409) throw new Error('published duplicate must be 409');

    // 7. Batch re-import on the resumed version must not add rows (same version, upsert by site code).
    const sha2 = 'c'.repeat(64);
    res = await upload('batch.xlsx', 4096, sha2, 'owner'); body = await res.json();
    const batchVersionId = body.version.id;
    const batch = [{ site_code: 'S-1', site_name: 'One' }, { site_code: 'S-2', site_name: 'Two' }];
    if (!process.env.MOD2_REGRESSION || process.env.MOD2_REGRESSION === 'batch') {
      for (const [actor, status, expected] of [['other', 'staging', 403], ['owner', 'ready', 409]]) {
        const row = mod2Versions.find(v => v.id === batchVersionId);
        row.status = status;
        const before = importCount;
        const denied = await mod2Request(`/api/admin/mod2/versions/${batchVersionId}/sites`, { sites: batch }, actor);
        row.status = 'staging';
        if (denied.status !== expected || importCount !== before) throw new Error(`batch guard: ${actor}/${status} expected ${expected} and no RPC, got ${denied.status}`);
      }
      console.log('MOD2 batch guard: denied synthetic non-owner and non-staging before RPC');
    }
    res = await mod2Request('/api/admin/mod2/versions/' + encodeURIComponent(batchVersionId) + '/sites', { sites: batch });
    const importBody = await res.json();
    if (res.status !== 200 || importBody.imported !== 2) throw new Error('first batch import failed: ' + res.status + ' ' + JSON.stringify(importBody));
    res = await mod2Request('/api/admin/mod2/versions/' + encodeURIComponent(batchVersionId) + '/sites', { sites: batch });
    if (res.status !== 200 || (await res.json()).imported !== 2) throw new Error('repeated batch import failed');
    if (mod2Sites.get(batchVersionId)?.size !== 2) throw new Error('repeated batch must not duplicate rows');
    importCount = 0;

    res = await upload('recovery.xlsx', storedBytes.length, fixtureSha); body = await res.json();
    if (res.status !== 201 || !body.upload?.token) throw new Error('recovery fixture init failed');
    const recoveryId = body.version.id;
    if (!process.env.MOD2_REGRESSION || process.env.MOD2_REGRESSION === 'recheck') {
      const row = mod2Versions.find(v => v.id === recoveryId);
      for (const [state, key, value] of [['match', 'status', 'ready'], ['missing', 'uploaded_by', otherUid], ['missing', 'raw_path', 'changed']]) {
        const before = signedCount;
        const original = row[key];
        stored = state;
        afterStorageRead = () => { row[key] = value; };
        res = await upload('recovery.xlsx', storedBytes.length, fixtureSha); body = await res.json();
        afterStorageRead = undefined;
        row[key] = original;
        if (res.status !== 409 || signedCount !== before || body.alreadyUploaded || body.upload) throw new Error(`resume recheck: changed ${key} expected 409 without signing, got ${res.status}`);
      }
      console.log('MOD2 resume recheck: changed status, owner and path denied after Storage read');
    }
    stored = 'named-missing';
    res = await upload('recovery.xlsx', storedBytes.length, fixtureSha); body = await res.json();
    if (res.status !== 201 || body.version.id !== recoveryId || !body.upload?.token || body.alreadyUploaded === true) {
      throw new Error('confirmed missing object must resume with a signed URL');
    }
    const beforeRecovery = signedCount;
    stored = 'match';
    res = await upload('recovery.xlsx', storedBytes.length, fixtureSha); body = await res.json();
    if (res.status !== 201 || body.version?.id !== recoveryId || body.version?.status !== 'staging' || body.alreadyUploaded !== true || body.upload) {
      throw new Error('committed object must resume same staging without a signed URL: ' + JSON.stringify(body));
    }
    for (const [state, expected] of [['wrong-size', 409], ['wrong-digest', 409], ['uncertain', 503], ['bucket-missing', 503], ['offline', 503]]) {
      stored = state;
      res = await upload('recovery.xlsx', storedBytes.length, fixtureSha); body = await res.json();
      if (res.status !== expected || body.alreadyUploaded || body.upload) throw new Error(`must fail closed for ${state}: ${res.status}`);
    }
    if (signedCount !== beforeRecovery || mod2Versions.find(v => v.id === recoveryId)?.status !== 'staging' || deleteCount !== 0) {
      throw new Error('verification must not sign, delete, or change staging');
    }
    console.log('MOD2 stored object recovery passed: matched, missing (legacy and named), size/digest mismatch, ambiguous HTTP 400, missing bucket, network failure');

    if (!process.env.MOD2_REGRESSION || process.env.MOD2_REGRESSION === 'setup') {
      const sha = 'e'.repeat(64);
      signFails = true;
      res = await upload('setup.xlsx', 2048, sha);
      const preserved = mod2Versions.find(v => v.raw_sha256 === sha);
      if (res.status !== 500 || !preserved || deleteCount !== 0) throw new Error('fresh setup failure must preserve staging without DELETE');
      signFails = false;
      stored = 'missing';
      res = await upload('setup.xlsx', 2048, sha); body = await res.json();
      if (res.status !== 201 || body.version.id !== preserved.id) throw new Error('setup recovery must reuse the preserved version');
      console.log('MOD2 setup failure: no DELETE, same owner reuses preserved staging');
    }

    // 8. Request validation still guards the entry point.
    res = await upload('fixture.txt', 2048, 'd'.repeat(64), 'owner');
    if (res.status !== 400) throw new Error('wrong extension must be 400');
    res = await upload('fixture.xlsx', 2048, 'not-a-hash', 'owner');
    if (res.status !== 400) throw new Error('invalid sha256 must be 400');

    console.log('MOD2 upload resume contract passed: fresh=201, same-owner-staging resume=201 same version no new row/no deletion, other-owner=409, size-mismatch=409, ready/published=409, failed resume keeps row retryable, batch re-import idempotent, validation kept');
  } finally {
    globalThis.fetch = originalUploadFetch;
    signedCount = 0; deleteCount = 0; signFails = false;
  }
}
console.log('Worker runtime tests passed');
