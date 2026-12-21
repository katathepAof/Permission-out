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
