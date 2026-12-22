import { createClient } from '@supabase/supabase-js';

const APP_VERSION = '2.1.0';
const ADMIN_PAGE_SIZE = 100;
const DATA_BUCKET = 'permission-out-admin-data';
const MOD1_ASSET_BUCKET = 'permission-out-data';
const MOD1_ASSET_PREFIXES = Object.freeze(['pea-area/v1/', 'uih-20072026/v1/', 'ufm/v1/']);
const DATA_FEATURE_BATCH_SIZE = 100;
const DATA_FILE_MAX_BYTES = 100 * 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const SHA8_PATTERN = /^[a-f0-9]{8}$/;
const SNAPSHOT_BUCKET = 'permission-out-snapshots';
const MODULE_PERMISSIONS = Object.freeze({
  mod1: { label: 'MOD 1', view: true, update: false },
  mod2: { label: 'MOD 2', view: true, update: false }
});

class HttpError extends Error {
  constructor(status, message, code = 'request_failed', retryable = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

function appConfig(env) {
  return {
    supabaseUrl: env.SUPABASE_URL || '',
    supabaseAnonKey: env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY || '',
    appName: 'ReconX',
    autosave: false,
    requireSupabase: true
  };
}

function configAssignment(env) {
  return `window.APP_CONFIG = ${JSON.stringify(appConfig(env))};`;
}

function noStoreHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff'
  };
}

function jsonResponse(payload, status = 200) {
  return Response.json(payload, {
    status,
    headers: {
      ...noStoreHeaders('application/json; charset=utf-8'),
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY'
    }
  });
}

function serviceRoleKey(env) {
  return env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '';
}

function adminClient(env) {
  const key = serviceRoleKey(env);
  if (!env.SUPABASE_URL || !key) {
    throw new HttpError(503, 'ยังไม่ได้ตั้งค่า SUPABASE_SERVICE_ROLE_KEY ใน Cloudflare Worker', 'admin_not_configured');
  }
  return createClient(env.SUPABASE_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  });
}

function bearerToken(request) {
  const value = request.headers.get('Authorization') || '';
  const match = value.match(/^Bearer\s+([^\s]+)$/i);
  if (!match) throw new HttpError(401, 'กรุณาเข้าสู่ระบบใหม่', 'unauthorized');
  return match[1];
}

async function requireAdmin(request, env) {
  const supabase = adminClient(env);
  const token = bearerToken(request);
  const { data: authData, error: authError } = await supabase.auth.getUser(token);
  if (authError || !authData.user) throw new HttpError(401, 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่', 'invalid_session');

  const profile = await getProfile(supabase, authData.user.id);
  const access = userAccess(authData.user, profile);
  if (!access.isActive) throw new HttpError(403, 'บัญชีนี้ถูกระงับการใช้งาน', 'account_inactive');
  if (access.role !== 'admin') throw new HttpError(403, 'เฉพาะผู้ดูแลระบบเท่านั้น', 'admin_required');
  return { supabase, user: authData.user, profile };
}

async function requireManager(request, env) {
  const session = await requireUser(request, env);
  if (!isManagementRole(session.access.role)) {
    throw new HttpError(403, 'เฉพาะ Admin หรือ Super User เท่านั้น', 'manager_required');
  }
  return session;
}

async function requireUser(request, env) {
  const supabase = adminClient(env);
  const token = bearerToken(request);
  const { data: authData, error: authError } = await supabase.auth.getUser(token);
  if (authError || !authData.user) throw new HttpError(401, 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่', 'invalid_session');
  const profile = await getProfile(supabase, authData.user.id);
  const access = userAccess(authData.user, profile);
  if (!access.isActive) throw new HttpError(403, 'บัญชีนี้ถูกระงับการใช้งาน', 'account_inactive');
  return { supabase, user: authData.user, profile, access };
}

async function requireModuleAccess(request, env, moduleKey, action = 'view') {
  const session = await requireUser(request, env);
  if (!hasModulePermission(session.access, moduleKey, action)) {
    throw new HttpError(403, 'บัญชีนี้ไม่มีสิทธิ์ใช้งานส่วนนี้', 'permission_denied');
  }
  return session;
}

async function requestJson(request, maxBytes = 20_000) {
  if (!request.headers.get('Content-Type')?.toLowerCase().includes('application/json')) {
    throw new HttpError(415, 'คำขอต้องเป็น application/json', 'unsupported_media_type');
  }
  const length = Number(request.headers.get('Content-Length') || 0);
  if (length > maxBytes) throw new HttpError(413, 'ข้อมูลคำขอมีขนาดใหญ่เกินไป', 'payload_too_large');
  try {
    const payload = await request.json();
    if (JSON.stringify(payload).length > maxBytes) {
      throw new HttpError(413, 'ข้อมูลคำขอมีขนาดใหญ่เกินไป', 'payload_too_large');
    }
    return payload;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'รูปแบบ JSON ไม่ถูกต้อง', 'invalid_json');
  }
}

function cleanText(value, label, maxLength, required = false) {
  const result = String(value ?? '').trim();
  if (required && !result) throw new HttpError(400, `กรุณากรอก${label}`, 'validation_error');
  if (result.length > maxLength) throw new HttpError(400, `${label}ต้องไม่เกิน ${maxLength} ตัวอักษร`, 'validation_error');
  return result;
}

function cleanEmail(value) {
  const email = cleanText(value, 'อีเมล', 254, true).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'รูปแบบอีเมลไม่ถูกต้อง', 'validation_error');
  }
  return email;
}

function cleanRole(value) {
  const role = String(value || 'user');
  if (!['admin', 'super_user', 'user'].includes(role)) throw new HttpError(400, 'สิทธิ์ผู้ใช้ไม่ถูกต้อง', 'validation_error');
  return role;
}

function isManagementRole(role) {
  return role === 'admin' || role === 'super_user';
}

function cleanUserId(value) {
  const id = String(value || '');
  if (!UUID_PATTERN.test(id)) throw new HttpError(400, 'รหัสผู้ใช้ไม่ถูกต้อง', 'validation_error');
  return id;
}

function userAccess(user, profile = {}) {
  const metadata = user?.app_metadata || {};
  const role = metadata.permission_out_role || profile.role || 'user';
  const metadataActive = metadata.permission_out_active;
  const isActive = metadataActive === undefined ? profile.is_active !== false : metadataActive !== false;
  const normalizedRole = ['admin', 'super_user'].includes(role) ? role : 'user';
  return {
    role: normalizedRole,
    isActive,
    permissions: normalizePermissions(profile.permissions || metadata.permission_out_permissions, normalizedRole)
  };
}

function cleanMod1AssetPath(value) {
  let path;
  try {
    path = decodeURIComponent(String(value || ''));
  } catch {
    throw new HttpError(400, 'เส้นทางไฟล์ข้อมูลไม่ถูกต้อง', 'validation_error');
  }
  const segments = path.split('/');
  if (
    path.length > 600 ||
    !MOD1_ASSET_PREFIXES.some(prefix => path.startsWith(prefix)) ||
    segments.some(segment => !segment || segment === '.' || segment === '..' || /[\\\u0000-\u001f]/.test(segment))
  ) {
    throw new HttpError(400, 'เส้นทางไฟล์ข้อมูลไม่ถูกต้อง', 'validation_error');
  }
  return path;
}

function encodeStoragePath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

function normalizePermissions(value, role = 'user') {
  const permissions = {};
  const hasFullAccess = isManagementRole(role);
  for (const [key, defaults] of Object.entries(MODULE_PERMISSIONS)) {
    const source = value && typeof value === 'object' ? value[key] || {} : {};
    permissions[key] = {
      label: defaults.label,
      view: hasFullAccess || source.view !== false,
      update: hasFullAccess || source.update === true
    };
  }
  return permissions;
}

function cleanPermissions(value, role = 'user') {
  const permissions = normalizePermissions(value, role);
  if (isManagementRole(role)) return permissions;
  for (const key of Object.keys(permissions)) {
    permissions[key].view = Boolean(permissions[key].view);
    permissions[key].update = Boolean(permissions[key].update && permissions[key].view);
  }
  return permissions;
}

function hasModulePermission(access, moduleKey, action = 'view') {
  if (isManagementRole(access.role)) return true;
  const permission = access.permissions?.[moduleKey];
  return action === 'update' ? permission?.view && permission?.update : permission?.view;
}

function missingAccessColumns(error) {
  return error?.code === '42703' || /role|is_active|permissions/i.test(String(error?.message || ''));
}

async function getProfile(supabase, id) {
  let result = await supabase
    .from('profiles')
    .select('id,display_name,organization,role,is_active,permissions,created_at')
    .eq('id', id)
    .maybeSingle();
  if (result.error && missingAccessColumns(result.error)) {
    result = await supabase
      .from('profiles')
      .select('id,display_name,organization,created_at')
      .eq('id', id)
      .maybeSingle();
  }
  if (result.error) throw result.error;
  return result.data || {};
}

async function getProfiles(supabase, ids) {
  if (!ids.length) return [];
  let result = await supabase
    .from('profiles')
    .select('id,display_name,organization,role,is_active,permissions,created_at')
    .in('id', ids);
  if (result.error && missingAccessColumns(result.error)) {
    result = await supabase
      .from('profiles')
      .select('id,display_name,organization,created_at')
      .in('id', ids);
  }
  if (result.error) throw result.error;
  return result.data || [];
}

async function saveProfile(supabase, profile, { updateOnly = false } = {}) {
  const write = data => updateOnly
    ? supabase.from('profiles').update(data).eq('id', profile.id)
    : supabase.from('profiles').upsert(data, { onConflict: 'id' });
  let result = await write(profile);
  if (result.error && missingAccessColumns(result.error)) {
    const { role, is_active: isActive, permissions, ...compatibleProfile } = profile;
    result = await write(compatibleProfile);
  }
  if (result.error) throw result.error;
}

async function ensureAnotherAdmin(supabase, targetId) {
  const { data, error } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (error) throw error;
  const candidates = (data?.users || []).filter(user => user.id !== targetId);
  const profiles = await getProfiles(supabase, candidates.map(user => user.id));
  const byId = new Map(profiles.map(profile => [profile.id, profile]));
  const hasAnotherAdmin = candidates.some(user => {
    const access = userAccess(user, byId.get(user.id));
    return access.role === 'admin' && access.isActive;
  });
  if (!hasAnotherAdmin) throw new HttpError(409, 'ระบบต้องมีผู้ดูแลที่ใช้งานได้อย่างน้อย 1 คน', 'last_admin');
}

function publicUser(user, profile = {}) {
  const access = userAccess(user, profile);
  return {
    id: user.id,
    email: user.email || '',
    displayName: profile.display_name || user.user_metadata?.display_name || '',
    organization: profile.organization || user.user_metadata?.organization || '',
    role: access.role,
    isActive: access.isActive,
    permissions: access.permissions,
    emailConfirmedAt: user.email_confirmed_at || null,
    lastSignInAt: user.last_sign_in_at || null,
    createdAt: user.created_at || profile.created_at || null
  };
}

async function listAdminUsers(request, env) {
  const { supabase } = await requireManager(request, env);
  const url = new URL(request.url);
  const page = Math.max(1, Math.min(100_000, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1));
  const perPage = Math.max(1, Math.min(ADMIN_PAGE_SIZE, Number.parseInt(url.searchParams.get('perPage') || '50', 10) || 50));
  const search = String(url.searchParams.get('search') || '').trim().toLowerCase().slice(0, 120);
  const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
  if (error) throw error;
  const users = data?.users || [];
  const ids = users.map(user => user.id);
  const profiles = await getProfiles(supabase, ids);
  const byId = new Map(profiles.map(profile => [profile.id, profile]));
  const result = users
    .map(user => publicUser(user, byId.get(user.id)))
    .filter(user => !search || `${user.email} ${user.displayName} ${user.organization}`.toLowerCase().includes(search));
  return jsonResponse({
    users: result,
    pagination: {
      page,
      perPage,
      total: data?.total ?? null,
      nextPage: data?.nextPage ?? null,
      lastPage: data?.lastPage ?? null
    }
  });
}

async function createAdminUser(request, env) {
  const { supabase, user: requester, access } = await requireManager(request, env);
  const payload = await requestJson(request);
  const email = cleanEmail(payload.email);
  const displayName = cleanText(payload.displayName, 'ชื่อผู้ใช้', 120, true);
  const organization = cleanText(payload.organization, 'หน่วยงาน', 160);
  const role = cleanRole(payload.role);
  if (access.role === 'super_user') {
    if (role === 'admin') {
      throw new HttpError(403, 'Super User ไม่สามารถขอสร้างบัญชี Admin ได้', 'role_escalation_denied');
    }
    const permissions = cleanPermissions(payload.permissions, role);
    const existing = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
    if (existing.error) throw existing.error;
    if ((existing.data?.users || []).some(user => user.email?.toLowerCase() === email)) {
      throw new HttpError(409, 'อีเมลนี้มีบัญชีอยู่แล้ว', 'email_exists');
    }
    const result = await supabase
      .from('user_creation_requests')
      .insert({
        email,
        display_name: displayName,
        organization: organization || null,
        requested_role: role,
        requested_permissions: permissions,
        requested_by: requester.id
      })
      .select('*')
      .single();
    if (result.error?.code === '23505') {
      throw new HttpError(409, 'อีเมลนี้มีคำขอที่รออนุมัติอยู่แล้ว', 'request_exists');
    }
    if (result.error) throw result.error;
    return jsonResponse({ request: publicUserRequest(result.data), approvalRequired: true }, 202);
  }

  const password = String(payload.password || '');
  if (password.length < 12 || password.length > 128) {
    throw new HttpError(400, 'รหัสผ่านต้องมี 12–128 ตัวอักษร', 'validation_error');
  }
  const isActive = payload.isActive === undefined ? true : Boolean(payload.isActive);
  const permissions = cleanPermissions(payload.permissions, role);
  const { data, error } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { display_name: displayName, organization },
    app_metadata: {
      permission_out_role: role,
      permission_out_active: isActive,
      permission_out_permissions: permissions
    },
    ban_duration: isActive ? 'none' : '876000h'
  });
  if (error || !data.user) throw error || new Error('สร้างผู้ใช้ไม่สำเร็จ');
  const profile = {
    id: data.user.id,
    display_name: displayName,
    organization: organization || null,
    role,
    permissions,
    is_active: isActive
  };
  try {
    await saveProfile(supabase, profile);
  } catch (profileError) {
    await supabase.auth.admin.deleteUser(data.user.id).catch(() => {});
    throw profileError;
  }
  return jsonResponse({ user: publicUser(data.user, profile) }, 201);
}

async function updateAdminUser(request, env, targetId) {
  const { supabase, user: requester, access: requesterAccess } = await requireManager(request, env);
  const id = cleanUserId(targetId);
  const payload = await requestJson(request);
  const { data: authUserData, error: authUserError } = await supabase.auth.admin.getUserById(id);
  if (authUserError || !authUserData.user) throw new HttpError(404, 'ไม่พบผู้ใช้', 'user_not_found');
  const existing = await getProfile(supabase, id);
  const existingAccess = userAccess(authUserData.user, existing);

  const role = cleanRole(payload.role ?? existingAccess.role);
  const isActive = payload.isActive === undefined ? existingAccess.isActive : Boolean(payload.isActive);
  if (requesterAccess.role === 'super_user' && (existingAccess.role !== 'user' || role !== 'user')) {
    throw new HttpError(403, 'Super User แก้ไขได้เฉพาะบัญชี User ทั่วไปและไม่สามารถเลื่อนสิทธิ์ได้', 'role_escalation_denied');
  }
  if (id === requester.id && (role !== 'admin' || !isActive)) {
    throw new HttpError(409, 'ไม่สามารถลดสิทธิ์หรือระงับบัญชีของตนเองได้', 'self_protection');
  }
  if (existingAccess.role === 'admin' && existingAccess.isActive && (role !== 'admin' || !isActive)) {
    await ensureAnotherAdmin(supabase, id);
  }

  const displayName = cleanText(payload.displayName ?? existing.display_name, 'ชื่อผู้ใช้', 120, true);
  const organization = cleanText(payload.organization ?? existing.organization, 'หน่วยงาน', 160);
  const permissions = cleanPermissions(payload.permissions ?? existingAccess.permissions, role);
  const authChanges = {
    user_metadata: { display_name: displayName, organization },
    app_metadata: {
      ...(authUserData.user.app_metadata || {}),
      permission_out_role: role,
      permission_out_active: isActive,
      permission_out_permissions: permissions
    },
    ban_duration: isActive ? 'none' : '876000h'
  };
  if (payload.email !== undefined) {
    authChanges.email = cleanEmail(payload.email);
    authChanges.email_confirm = true;
  }
  if (payload.password) {
    const password = String(payload.password);
    if (password.length < 12 || password.length > 128) {
      throw new HttpError(400, 'รหัสผ่านต้องมี 12–128 ตัวอักษร', 'validation_error');
    }
    authChanges.password = password;
  }
  const { data, error } = await supabase.auth.admin.updateUserById(id, authChanges);
  if (error || !data.user) throw error || new Error('แก้ไขผู้ใช้ไม่สำเร็จ');
  const profile = { id, display_name: displayName, organization: organization || null, role, permissions, is_active: isActive };
  await saveProfile(supabase, profile, { updateOnly: true });
  return jsonResponse({ user: publicUser(data.user, profile) });
}

async function deleteAdminUser(request, env, targetId) {
  const { supabase, user: requester, access: requesterAccess } = await requireManager(request, env);
  const id = cleanUserId(targetId);
  if (id === requester.id) throw new HttpError(409, 'ไม่สามารถลบบัญชีของตนเองได้', 'self_protection');
  const { data, error: userError } = await supabase.auth.admin.getUserById(id);
  if (userError || !data.user) throw new HttpError(404, 'ไม่พบผู้ใช้', 'user_not_found');
  const profile = await getProfile(supabase, id);
  const access = userAccess(data.user, profile);
  if (requesterAccess.role === 'super_user' && access.role !== 'user') {
    throw new HttpError(403, 'Super User ลบได้เฉพาะบัญชี User ทั่วไป', 'role_escalation_denied');
  }
  if (access.role === 'admin' && access.isActive) await ensureAnotherAdmin(supabase, id);
  const { error } = await supabase.auth.admin.deleteUser(id);
  if (error) throw error;
  return jsonResponse({ ok: true });
}

function publicUserRequest(request) {
  return {
    id: request.id,
    email: request.email,
    displayName: request.display_name,
    organization: request.organization || '',
    requestedRole: request.requested_role,
    permissions: request.requested_permissions || {},
    status: request.status,
    requestedBy: request.requested_by,
    reviewedBy: request.reviewed_by,
    approvedUserId: request.approved_user_id,
    reviewNote: request.review_note || '',
    createdAt: request.created_at,
    reviewedAt: request.reviewed_at,
    updatedAt: request.updated_at
  };
}

async function listUserCreationRequests(request, env) {
  const { supabase, user, access } = await requireManager(request, env);
  let query = supabase
    .from('user_creation_requests')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(200);
  if (access.role === 'super_user') query = query.eq('requested_by', user.id);
  const { data, error } = await query;
  if (error) throw error;
  return jsonResponse({ requests: (data || []).map(publicUserRequest) });
}

async function reviewUserCreationRequest(request, env, requestId) {
  const { supabase, user: reviewer } = await requireAdmin(request, env);
  const id = cleanUserId(requestId);
  const payload = await requestJson(request);
  const action = String(payload.action || '');
  if (!['approve', 'reject'].includes(action)) {
    throw new HttpError(400, 'การดำเนินการต้องเป็น approve หรือ reject', 'validation_error');
  }
  const reviewNote = cleanText(payload.reviewNote, 'หมายเหตุ', 500);
  const current = await supabase.from('user_creation_requests').select('*').eq('id', id).maybeSingle();
  if (current.error) throw current.error;
  if (!current.data) throw new HttpError(404, 'ไม่พบคำขอ', 'request_not_found');
  if (current.data.status !== 'pending') {
    throw new HttpError(409, 'คำขอนี้ถูกดำเนินการแล้ว', 'request_already_reviewed');
  }
  if (action === 'reject') {
    const rejected = await supabase
      .from('user_creation_requests')
      .update({ status: 'rejected', reviewed_by: reviewer.id, reviewed_at: new Date().toISOString(), review_note: reviewNote || null, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('status', 'pending')
      .select('*')
      .single();
    if (rejected.error) throw rejected.error;
    return jsonResponse({ request: publicUserRequest(rejected.data) });
  }

  const claimed = await supabase
    .from('user_creation_requests')
    .update({ status: 'processing', reviewed_by: reviewer.id, review_note: reviewNote || null, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'pending')
    .select('*')
    .maybeSingle();
  if (claimed.error) throw claimed.error;
  if (!claimed.data) throw new HttpError(409, 'คำขอนี้กำลังถูกดำเนินการโดย Admin คนอื่น', 'request_in_progress');

  const requestedRole = cleanRole(claimed.data.requested_role);
  if (requestedRole === 'admin') throw new HttpError(403, 'คำขอไม่สามารถสร้างบัญชี Admin ได้', 'role_escalation_denied');
  const permissions = cleanPermissions(claimed.data.requested_permissions, requestedRole);
  let invitedUserId = null;
  try {
    const invited = await supabase.auth.admin.inviteUserByEmail(claimed.data.email, {
      data: {
        display_name: claimed.data.display_name,
        organization: claimed.data.organization || ''
      }
    });
    if (invited.error || !invited.data.user) throw invited.error || new Error('ส่งคำเชิญไม่สำเร็จ');
    invitedUserId = invited.data.user.id;
    const authUser = await supabase.auth.admin.updateUserById(invited.data.user.id, {
      app_metadata: {
        ...(invited.data.user.app_metadata || {}),
        permission_out_role: requestedRole,
        permission_out_active: true,
        permission_out_permissions: permissions
      }
    });
    if (authUser.error || !authUser.data.user) throw authUser.error || new Error('กำหนดสิทธิ์ผู้ใช้ไม่สำเร็จ');
    const profile = {
      id: authUser.data.user.id,
      display_name: claimed.data.display_name,
      organization: claimed.data.organization || null,
      role: requestedRole,
      permissions,
      is_active: true
    };
    await saveProfile(supabase, profile);
    const approved = await supabase
      .from('user_creation_requests')
      .update({
        status: 'approved',
        approved_user_id: authUser.data.user.id,
        reviewed_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      })
      .eq('id', id)
      .select('*')
      .single();
    if (approved.error) throw approved.error;
    return jsonResponse({ request: publicUserRequest(approved.data), user: publicUser(authUser.data.user, profile) });
  } catch (error) {
    if (invitedUserId) await supabase.auth.admin.deleteUser(invitedUserId).catch(() => {});
    await supabase
      .from('user_creation_requests')
      .update({ status: 'pending', reviewed_by: null, review_note: null, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('status', 'processing');
    throw error;
  }
}

function cleanDataSource(value) {
  const source = String(value || '').toLowerCase();
  if (!['pea', 'ufm', 'road', 'building'].includes(source)) throw new HttpError(400, 'ประเภทชุดข้อมูลต้องเป็น PEA, UFM, Road หรือ Building', 'validation_error');
  return source;
}

function cleanDatasetFileName(value) {
  const fileName = cleanText(value, 'ชื่อไฟล์', 240, true).normalize('NFKC');
  if (/[\/\\\u0000-\u001f]/.test(fileName) || !/\.(kml|kmz)$/i.test(fileName)) {
    throw new HttpError(400, 'รองรับเฉพาะชื่อไฟล์ .kml หรือ .kmz ที่ไม่มี path', 'validation_error');
  }
  return {
    displayName: fileName,
    canonicalName: fileName.toLocaleLowerCase('en-US')
  };
}

function sourceForDatasetFile(selectedSource, fileName) {
  if (selectedSource === 'pea' && /(?:^|[_\s-])maxi(?:fiber)?(?:[_\s.-]|$)/i.test(fileName)) return 'ufm';
  return selectedSource;
}

function cleanSha256(value) {
  const hash = String(value || '').toLowerCase();
  if (!SHA256_PATTERN.test(hash)) throw new HttpError(400, 'SHA-256 ของไฟล์ไม่ถูกต้อง', 'validation_error');
  return hash;
}

function cleanFileSize(value) {
  const size = Number(value);
  if (!Number.isSafeInteger(size) || size < 1 || size > DATA_FILE_MAX_BYTES) {
    throw new HttpError(400, 'ไฟล์ต้องมีขนาดไม่เกิน 100 MB', 'validation_error');
  }
  return size;
}

function publicDatasetVersion(version) {
  return {
    id: version.id,
    datasetId: version.dataset_id,
    versionNo: version.version_no,
    status: version.status,
    rawSha256: version.raw_sha256,
    rawSize: Number(version.raw_size || 0),
    featureCount: version.feature_count || 0,
    newCount: version.new_count || 0,
    updatedCount: version.updated_count || 0,
    removedCount: version.removed_count || 0,
    unchangedCount: version.unchanged_count || 0,
    errorMessage: version.error_message || '',
    uploadedBy: version.uploaded_by,
    createdAt: version.created_at,
    validatedAt: version.validated_at,
    publishedAt: version.published_at
  };
}

async function listManagedDatasets(request, env) {
  const { supabase } = await requireModuleAccess(request, env, 'mod1', 'update');
  const { data: datasets, error: datasetError } = await supabase
    .from('managed_datasets')
    .select('id,source,canonical_name,display_name,active_version_id,created_at,updated_at')
    .order('source')
    .order('display_name');
  if (datasetError) throw datasetError;
  const ids = (datasets || []).map(dataset => dataset.id);
  const { data: versions, error: versionError } = ids.length
    ? await supabase
      .from('managed_dataset_versions')
      .select('id,dataset_id,version_no,status,raw_sha256,raw_size,feature_count,new_count,updated_count,removed_count,unchanged_count,error_message,uploaded_by,created_at,validated_at,published_at')
      .in('dataset_id', ids)
      .order('version_no', { ascending: false })
    : { data: [], error: null };
  if (versionError) throw versionError;
  const versionsByDataset = new Map();
  for (const version of versions || []) {
    if (!versionsByDataset.has(version.dataset_id)) versionsByDataset.set(version.dataset_id, []);
    versionsByDataset.get(version.dataset_id).push(publicDatasetVersion(version));
  }
  return jsonResponse({
    datasets: (datasets || []).map(dataset => ({
      id: dataset.id,
      source: dataset.source,
      canonicalName: dataset.canonical_name,
      displayName: dataset.display_name,
      activeVersionId: dataset.active_version_id,
      createdAt: dataset.created_at,
      updatedAt: dataset.updated_at,
      versions: versionsByDataset.get(dataset.id) || []
    }))
  });
}

async function createDatasetUpload(request, env) {
  const { supabase, user } = await requireModuleAccess(request, env, 'mod1', 'update');
  const payload = await requestJson(request, 30_000);
  const { displayName, canonicalName } = cleanDatasetFileName(payload.fileName);
  const source = sourceForDatasetFile(cleanDataSource(payload.source), displayName);
  const rawSha256 = cleanSha256(payload.sha256);
  const rawSize = cleanFileSize(payload.size);

  let { data: dataset, error: datasetError } = await supabase
    .from('managed_datasets')
    .select('id,source,canonical_name,display_name,active_version_id')
    .eq('source', source)
    .eq('canonical_name', canonicalName)
    .maybeSingle();
  if (datasetError) throw datasetError;
  if (!dataset) {
    const created = await supabase
      .from('managed_datasets')
      .insert({ source, canonical_name: canonicalName, display_name: displayName })
      .select('id,source,canonical_name,display_name,active_version_id')
      .single();
    if (created.error) throw created.error;
    dataset = created.data;
  }

  const duplicate = await supabase
    .from('managed_dataset_versions')
    .select('id,status,version_no')
    .eq('dataset_id', dataset.id)
    .eq('raw_sha256', rawSha256)
    .in('status', ['staging', 'ready', 'active'])
    .maybeSingle();
  if (duplicate.error) throw duplicate.error;
  if (duplicate.data) {
    throw new HttpError(409, `ไฟล์นี้ตรงกับเวอร์ชัน ${duplicate.data.version_no} ที่มีอยู่แล้ว`, 'duplicate_file');
  }

  const latest = await supabase
    .from('managed_dataset_versions')
    .select('version_no')
    .eq('dataset_id', dataset.id)
    .order('version_no', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latest.error) throw latest.error;
  const versionNo = (latest.data?.version_no || 0) + 1;
  const rawPath = `${source}/${dataset.id}/v${versionNo}/${displayName}`;
  const inserted = await supabase
    .from('managed_dataset_versions')
    .insert({
      dataset_id: dataset.id,
      version_no: versionNo,
      raw_path: rawPath,
      raw_sha256: rawSha256,
      raw_size: rawSize,
      uploaded_by: user.id
    })
    .select('id,dataset_id,version_no,status,raw_sha256,raw_size,feature_count,new_count,updated_count,removed_count,unchanged_count,error_message,uploaded_by,created_at,validated_at,published_at')
    .single();
  if (inserted.error) throw inserted.error;

  const signed = await supabase.storage.from(DATA_BUCKET).createSignedUploadUrl(rawPath);
  if (signed.error || !signed.data?.token) {
    await supabase.from('managed_dataset_versions').delete().eq('id', inserted.data.id);
    throw signed.error || new Error('สร้าง URL สำหรับอัปโหลดไม่สำเร็จ');
  }
  await supabase.from('managed_dataset_audit').insert({
    dataset_id: dataset.id,
    version_id: inserted.data.id,
    action: 'upload',
    actor_id: user.id,
    detail: { file_name: displayName, raw_size: rawSize, raw_sha256: rawSha256 }
  });
  return jsonResponse({
    dataset: {
      id: dataset.id,
      source,
      displayName,
      canonicalName,
      activeVersionId: dataset.active_version_id
    },
    version: publicDatasetVersion(inserted.data),
    upload: { bucket: DATA_BUCKET, path: signed.data.path || rawPath, token: signed.data.token }
  }, 201);
}

function validateCoordinatePair(pair) {
  return Array.isArray(pair)
    && pair.length >= 2
    && Number.isFinite(pair[0])
    && Number.isFinite(pair[1])
    && pair[0] >= -180
    && pair[0] <= 180
    && pair[1] >= -90
    && pair[1] <= 90;
}

function validateManagedFeature(value, index) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, `Feature ลำดับ ${index + 1} ไม่ถูกต้อง`, 'validation_error');
  }
  const logicalId = cleanText(value.logical_id, 'รหัส Feature', 500, true);
  const sourceIndex = Number(value.source_index);
  if (!Number.isInteger(sourceIndex) || sourceIndex < 0) {
    throw new HttpError(400, `source_index ลำดับ ${index + 1} ไม่ถูกต้อง`, 'validation_error');
  }
  const name = cleanText(value.name, 'ชื่อ Feature', 500) || 'ไม่ระบุชื่อ';
  const properties = value.properties && typeof value.properties === 'object' && !Array.isArray(value.properties)
    ? value.properties
    : {};
  if (JSON.stringify(properties).length > 32_000) {
    throw new HttpError(400, `Metadata ของ ${name} มีขนาดใหญ่เกินไป`, 'validation_error');
  }
  const geometry = value.geometry;
  if (!geometry || !['LineString', 'MultiLineString', 'Polygon', 'MultiPolygon'].includes(geometry.type)) {
    throw new HttpError(400, `${name} ต้องเป็น LineString, MultiLineString, Polygon หรือ MultiPolygon`, 'validation_error');
  }
  let coordinateCount = 0;
  const countCoordinates = coordinates => {
    if (validateCoordinatePair(coordinates)) {
      coordinateCount += 1;
      return true;
    }
    return Array.isArray(coordinates) && coordinates.length > 0 && coordinates.every(countCoordinates);
  };
  if (!countCoordinates(geometry.coordinates)) {
    throw new HttpError(400, `พิกัดของ ${name} ไม่ถูกต้อง`, 'validation_error');
  }
  if (coordinateCount > 50_000) throw new HttpError(400, `${name} มีพิกัดมากเกิน 50,000 จุด`, 'validation_error');
  return { logical_id: logicalId, source_index: sourceIndex, name, properties, geometry };
}

async function importDatasetFeatureBatch(request, env, versionId) {
  const { supabase } = await requireModuleAccess(request, env, 'mod1', 'update');
  const id = cleanUserId(versionId);
  const payload = await requestJson(request, 5_000_000);
  if (!Array.isArray(payload.features) || !payload.features.length || payload.features.length > DATA_FEATURE_BATCH_SIZE) {
    throw new HttpError(400, `หนึ่งชุดต้องมี Feature 1-${DATA_FEATURE_BATCH_SIZE} รายการ`, 'validation_error');
  }
  const features = payload.features.map(validateManagedFeature);
  const { data, error } = await supabase.rpc('import_managed_dataset_features', {
    p_version_id: id,
    p_features: features
  });
  if (error) throw error;
  return jsonResponse({ imported: Number(data || 0) });
}

async function completeDatasetVersion(request, env, versionId) {
  const { supabase, user } = await requireModuleAccess(request, env, 'mod1', 'update');
  const id = cleanUserId(versionId);
  const versionResult = await supabase
    .from('managed_dataset_versions')
    .select('id,dataset_id,raw_path,raw_size,status')
    .eq('id', id)
    .single();
  if (versionResult.error || !versionResult.data) throw new HttpError(404, 'ไม่พบเวอร์ชันข้อมูล', 'version_not_found');
  if (versionResult.data.status !== 'staging') throw new HttpError(409, 'เวอร์ชันนี้ไม่ได้อยู่ใน Staging', 'invalid_version_state');
  const pathParts = versionResult.data.raw_path.split('/');
  const objectName = pathParts.pop();
  const directory = pathParts.join('/');
  const stored = await supabase.storage.from(DATA_BUCKET).list(directory, { search: objectName, limit: 10 });
  if (stored.error) throw stored.error;
  const object = (stored.data || []).find(item => item.name === objectName);
  if (!object) throw new HttpError(409, 'ยังไม่พบไฟล์ต้นฉบับใน Storage', 'raw_file_missing');
  const storedSize = Number(object.metadata?.size || 0);
  if (storedSize && storedSize !== Number(versionResult.data.raw_size)) {
    throw new HttpError(409, 'ขนาดไฟล์ใน Storage ไม่ตรงกับไฟล์ที่ตรวจสอบ', 'raw_file_size_mismatch');
  }
  const { data, error } = await supabase.rpc('finalize_managed_dataset_version', {
    p_version_id: id,
    p_actor_id: user.id
  });
  if (error) throw error;
  return jsonResponse({ version: publicDatasetVersion(data) });
}

async function publishDatasetVersion(request, env, versionId) {
  const { supabase, user } = await requireModuleAccess(request, env, 'mod1', 'update');
  const id = cleanUserId(versionId);
  const { data, error } = await supabase.rpc('publish_managed_dataset_version', {
    p_version_id: id,
    p_actor_id: user.id
  });
  if (error) throw error;
  return jsonResponse({ version: publicDatasetVersion(data) });
}

async function failDatasetVersion(request, env, versionId) {
  const { supabase, user } = await requireModuleAccess(request, env, 'mod1', 'update');
  const id = cleanUserId(versionId);
  const payload = await requestJson(request, 20_000);
  const message = cleanText(payload.message, 'รายละเอียดข้อผิดพลาด', 1000) || 'การนำเข้าไม่สำเร็จ';
  const current = await supabase
    .from('managed_dataset_versions')
    .select('id,dataset_id,status')
    .eq('id', id)
    .single();
  if (current.error || !current.data) throw new HttpError(404, 'ไม่พบเวอร์ชันข้อมูล', 'version_not_found');
  if (!['staging', 'ready'].includes(current.data.status)) {
    throw new HttpError(409, 'ไม่สามารถเปลี่ยนสถานะเวอร์ชันนี้ได้', 'invalid_version_state');
  }
  const updated = await supabase
    .from('managed_dataset_versions')
    .update({ status: 'failed', error_message: message })
    .eq('id', id);
  if (updated.error) throw updated.error;
  await supabase.from('managed_dataset_audit').insert({
    dataset_id: current.data.dataset_id,
    version_id: id,
    action: 'fail',
    actor_id: user.id,
    detail: { message }
  });
  return jsonResponse({ ok: true });
}

async function activeDatasetCatalog(request, env) {
  const { supabase } = await requireModuleAccess(request, env, 'mod1', 'view');
  const url = new URL(request.url);
  const source = cleanDataSource(url.searchParams.get('source'));
  const datasets = await supabase
    .from('managed_datasets')
    .select('id,source,canonical_name,display_name,active_version_id,updated_at')
    .eq('source', source)
    .not('active_version_id', 'is', null)
    .order('display_name');
  if (datasets.error) throw datasets.error;
  const activeIds = (datasets.data || []).map(dataset => dataset.active_version_id);
  const versions = activeIds.length
    ? await supabase
      .from('managed_dataset_versions')
      .select('id,version_no,feature_count,published_at,snapshot_sha256,snapshot_bytes,snapshot_built_at')
      .in('id', activeIds)
    : { data: [], error: null };
  if (versions.error) throw versions.error;
  const byId = new Map((versions.data || []).map(version => [version.id, version]));
  return jsonResponse({
    source,
    items: (datasets.data || []).map(dataset => {
      const version = byId.get(dataset.active_version_id) || {};
      return {
        id: dataset.id,
        name: dataset.display_name,
        canonicalName: dataset.canonical_name,
        managed: true,
        versionId: version.id || dataset.active_version_id,
        lineCount: version.feature_count || 0,
        featureCount: version.feature_count || 0,
        versionNo: version.version_no || 0,
        publishedAt: version.published_at || dataset.updated_at,
        snapshotUrl: version.snapshot_sha256 && version.snapshot_bytes && version.snapshot_built_at
          ? `/api/data/snapshots/${version.id}/${version.snapshot_sha256.slice(0, 8)}.json.gz` : null,
        snapshotSha256: version.snapshot_sha256 || null,
        snapshotBytes: version.snapshot_bytes == null ? null : Number(version.snapshot_bytes),
        snapshotBuiltAt: version.snapshot_built_at || null
      };
    })
  });
}

async function activeDatasetSnapshot(request, env, versionId, sha8) {
  const { supabase, access } = await requireModuleAccess(request, env, 'mod1', 'view');
  if (!UUID_PATTERN.test(versionId) || !SHA8_PATTERN.test(sha8)) {
    throw new HttpError(404, 'ไม่พบ Snapshot', 'snapshot_missing');
  }
  const versionResult = await supabase.from('managed_dataset_versions')
    .select('id,dataset_id,status,snapshot_path,snapshot_sha256,snapshot_bytes,snapshot_built_at')
    .eq('id', versionId).maybeSingle();
  if (versionResult.error) throw versionResult.error;
  const version = versionResult.data;
  if (!version || !version.snapshot_path || !version.snapshot_sha256 || !version.snapshot_bytes || !version.snapshot_built_at) {
    throw new HttpError(404, 'ไม่พบ Snapshot', 'snapshot_missing');
  }
  const datasetResult = await supabase.from('managed_datasets').select('id,active_version_id').eq('id', version.dataset_id).maybeSingle();
  if (datasetResult.error) throw datasetResult.error;
  if (!datasetResult.data || (!isManagementRole(access.role) && datasetResult.data.active_version_id !== version.id)) {
    throw new HttpError(404, 'ไม่พบเวอร์ชันข้อมูลที่เผยแพร่แล้ว', 'snapshot_missing');
  }
  if (!version.snapshot_sha256.startsWith(sha8)) throw new HttpError(404, 'ไม่พบ Snapshot', 'snapshot_missing');
  const etag = `"${version.snapshot_sha256}"`;
  const headers = {
    'ETag': etag,
    'Cache-Control': 'private, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff'
  };
  if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
  const downloaded = await supabase.storage.from(SNAPSHOT_BUCKET).download(version.snapshot_path);
  if (downloaded.error || !downloaded.data) throw new HttpError(503, 'โหลด Snapshot ไม่สำเร็จ กรุณาลองใหม่', 'storage_unavailable', true);
  return new Response(downloaded.data.stream(), { status: 200, headers: {
    ...headers,
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(version.snapshot_bytes)
  }});
}

async function activeDatasetFeatures(request, env, datasetId) {
  const { supabase } = await requireModuleAccess(request, env, 'mod1', 'view');
  const id = cleanUserId(datasetId);
  const url = new URL(request.url);
  const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0);
  const limit = Math.max(1, Math.min(200, Number.parseInt(url.searchParams.get('limit') || '500', 10) || 500));
  const dataset = await supabase
    .from('managed_datasets')
    .select('id,display_name,active_version_id')
    .eq('id', id)
    .single();
  if (dataset.error || !dataset.data?.active_version_id) throw new HttpError(404, 'ไม่พบชุดข้อมูลที่เผยแพร่แล้ว', 'dataset_not_found');
  const features = await supabase
    .from('managed_dataset_features')
    .select('source_index,name,properties,geometry')
    .eq('version_id', dataset.data.active_version_id)
    .order('source_index')
    .range(offset, offset + limit - 1);
  if (features.error) throw features.error;
  const rows = features.data || [];
  const lines = [];
  for (const feature of rows) {
    const geometryLines = feature.geometry?.type === 'MultiLineString'
      ? feature.geometry.coordinates
      : [feature.geometry?.coordinates];
    for (const coordinates of geometryLines) {
      if (Array.isArray(coordinates) && coordinates.length >= 2) {
        lines.push({ c: coordinates, n: feature.name, p: feature.properties || {} });
      }
    }
  }
  return jsonResponse({
    datasetId: id,
    versionId: dataset.data.active_version_id,
    offset,
    limit,
    nextOffset: rows.length === limit ? offset + limit : null,
    lines
  });
}

function mod2ListParam(searchParams, name) {
  const raw = String(searchParams.get(name) || '').trim();
  if (!raw) return null;
  const values = [...new Set(raw.split(',').map(value => value.trim()).filter(Boolean))];
  if (values.length > 50 || values.some(value => value.length > 200)) {
    throw new HttpError(400, `ตัวกรอง ${name} ไม่ถูกต้อง`, 'validation_error');
  }
  return values;
}

function mod2BboxParam(searchParams) {
  const raw = String(searchParams.get('bbox') || '').trim();
  if (!raw) return null;
  const bbox = raw.split(',').map(Number);
  if (
    bbox.length !== 4
    || !bbox.every(Number.isFinite)
    || bbox[0] < -180 || bbox[2] > 180
    || bbox[1] < -90 || bbox[3] > 90
    || bbox[0] >= bbox[2] || bbox[1] >= bbox[3]
  ) {
    throw new HttpError(400, 'ขอบเขตแผนที่ไม่ถูกต้อง', 'validation_error');
  }
  return bbox;
}

async function activeMod2Catalog(request, env) {
  const { supabase, access } = await requireModuleAccess(request, env, 'mod2', 'view');
  const datasets = await supabase.from('mod2_site_datasets').select('id,active_version_id,updated_at').not('active_version_id', 'is', null).order('id');
  if (datasets.error) throw datasets.error;
  const versionIds = (datasets.data || []).map(item => item.active_version_id);
  const versions = versionIds.length
    ? await supabase.from('mod2_site_versions').select('id,dataset_id,row_count,snapshot_path,snapshot_sha256,snapshot_bytes,snapshot_built_at,snapshot_admin_path,snapshot_admin_sha256,snapshot_admin_bytes,snapshot_admin_built_at').in('id', versionIds)
    : { data: [], error: null };
  if (versions.error) throw versions.error;
  const byId = new Map((versions.data || []).map(version => [version.id, version]));
  const item = (datasets.data || [])[0];
  if (!item) return jsonResponse({ schema: 1, datasetId: null, versionId: null, count: 0, updatedAt: null, snapshotUrl: null, snapshotSha256: null, snapshotBytes: null, snapshotAudience: null });
  const version = byId.get(item.active_version_id) || {};
  const admin = isManagementRole(access.role) && version.snapshot_admin_path && version.snapshot_admin_sha256 && version.snapshot_admin_bytes != null && version.snapshot_admin_built_at;
  const audience = admin ? 'admin' : 'viewer';
  const sha = admin ? version.snapshot_admin_sha256 : version.snapshot_sha256;
  const bytes = admin ? version.snapshot_admin_bytes : version.snapshot_bytes;
  const builtAt = admin ? version.snapshot_admin_built_at : version.snapshot_built_at;
  return jsonResponse({ schema: 1, datasetId: item.id, versionId: version.id || item.active_version_id, count: Number(version.row_count || 0), updatedAt: builtAt || item.updated_at, snapshotUrl: sha && bytes != null && builtAt ? `/api/mod2/snapshots/${version.id || item.active_version_id}/${audience}/${sha.slice(0, 8)}.json.gz` : null, snapshotSha256: sha || null, snapshotBytes: bytes == null ? null : Number(bytes), snapshotAudience: sha && bytes != null && builtAt ? audience : null });
}

async function activeMod2Snapshot(request, env, versionId, audience, sha8) {
  const { supabase, access } = await requireModuleAccess(request, env, 'mod2', 'view');
  if (!UUID_PATTERN.test(versionId) || !SHA8_PATTERN.test(sha8) || !['admin', 'viewer'].includes(audience)) throw new HttpError(404, 'ไม่พบ Snapshot', 'snapshot_missing');
  if (audience === 'admin' && !isManagementRole(access.role)) throw new HttpError(403, 'ไม่มีสิทธิ์ดู Snapshot ผู้ดูแล', 'permission_denied');
  const versionResult = await supabase.from('mod2_site_versions').select('id,dataset_id,status,snapshot_path,snapshot_sha256,snapshot_bytes,snapshot_built_at,snapshot_admin_path,snapshot_admin_sha256,snapshot_admin_bytes,snapshot_admin_built_at').eq('id', versionId).maybeSingle();
  if (versionResult.error) throw versionResult.error;
  const version = versionResult.data;
  if (!version) throw new HttpError(404, 'ไม่พบ Snapshot', 'snapshot_missing');
  const dataset = await supabase.from('mod2_site_datasets').select('id,active_version_id').eq('id', version.dataset_id).maybeSingle();
  if (dataset.error) throw dataset.error;
  if (!dataset.data || (!isManagementRole(access.role) && dataset.data.active_version_id !== version.id)) throw new HttpError(404, 'ไม่พบเวอร์ชันข้อมูลที่เผยแพร่แล้ว', 'snapshot_missing');
  const prefix = audience === 'admin' ? 'snapshot_admin' : 'snapshot';
  const path = version[`${prefix}_path`]; const sha = version[`${prefix}_sha256`]; const bytes = version[`${prefix}_bytes`]; const builtAt = version[`${prefix}_built_at`];
  if (!path || !sha || bytes == null || !builtAt || !sha.startsWith(sha8)) throw new HttpError(404, 'ไม่พบ Snapshot', 'snapshot_missing');
  const etag = `"${sha}"`;
  const headers = { ETag: etag, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' };
  if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
  const downloaded = await supabase.storage.from(SNAPSHOT_BUCKET).download(path);
  if (downloaded.error || !downloaded.data) throw new HttpError(503, 'โหลด Snapshot ไม่สำเร็จ กรุณาลองใหม่', 'storage_unavailable', true);
  return new Response(downloaded.data.stream(), { status: 200, headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes) } });
}
async function activeMod2Sites(request, env) {
  const { supabase, access } = await requireModuleAccess(request, env, 'mod2', 'view');
  const url = new URL(request.url);
  const afterId = Math.max(0, Number.parseInt(url.searchParams.get('after') || '0', 10) || 0);
  const limit = Math.max(1, Math.min(200, Number.parseInt(url.searchParams.get('limit') || '500', 10) || 500));
  const query = cleanText(url.searchParams.get('query'), 'คำค้นหา', 200);
  const result = await supabase.rpc('get_mod2_site_page', {
    p_after_id: afterId,
    p_limit: limit,
    p_bbox: mod2BboxParam(url.searchParams),
    p_query: query || null,
    p_regionals: mod2ListParam(url.searchParams, 'regional'),
    p_uih_areas: mod2ListParam(url.searchParams, 'area'),
    p_provinces: mod2ListParam(url.searchParams, 'province'),
    p_site_grades: mod2ListParam(url.searchParams, 'grade'),
    p_types_of_digit: mod2ListParam(url.searchParams, 'type'),
    p_owners: mod2ListParam(url.searchParams, 'owner')
  });
  if (result.error) throw result.error;
  const payload = result.data || {
    type: 'FeatureCollection',
    features: [],
    nextAfter: null,
    count: 0
  };
  if (!isManagementRole(access.role)) {
    for (const feature of payload.features || []) {
      const properties = feature?.properties;
      if (!properties || typeof properties !== 'object') continue;
      for (const key of Object.keys(properties)) {
        if (key.toLocaleLowerCase('en-US') === 'opex') delete properties[key];
      }
      if (properties.extra_properties && typeof properties.extra_properties === 'object') {
        for (const key of Object.keys(properties.extra_properties)) {
          const normalized = key.toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim();
          if (normalized === 'opex' || normalized.includes('total opex')) delete properties.extra_properties[key];
        }
      }
    }
  }
  return jsonResponse(payload);
}

function cleanMod2SiteId(value) {
  const id = Number.parseInt(String(value || ''), 10);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new HttpError(400, 'รหัสไซต์ไม่ถูกต้อง', 'validation_error');
  }
  return id;
}

function cleanMod2CommentId(value) {
  const id = Number.parseInt(String(value || ''), 10);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new HttpError(400, 'รหัสความคิดเห็นไม่ถูกต้อง', 'validation_error');
  }
  return id;
}

async function activeMod2Site(supabase, id) {
  const siteResult = await supabase.from('mod2_sites').select('*').eq('id', id).maybeSingle();
  if (siteResult.error) throw siteResult.error;
  if (!siteResult.data) throw new HttpError(404, 'ไม่พบไซต์นี้', 'not_found');
  const datasetResult = await supabase
    .from('mod2_site_datasets')
    .select('id,active_version_id')
    .eq('active_version_id', siteResult.data.version_id)
    .maybeSingle();
  if (datasetResult.error) throw datasetResult.error;
  if (!datasetResult.data) throw new HttpError(404, 'ไซต์นี้ไม่ได้อยู่ในชุดข้อมูลที่เผยแพร่', 'not_found');
  return { site: siteResult.data, dataset: datasetResult.data };
}

function mod2SiteFeature(site, includeOpex = false) {
  return {
    type: 'Feature',
    id: site.id,
    geometry: {
      type: 'Point',
      coordinates: [Number(site.longitude), Number(site.latitude)]
    },
    properties: {
      site_code: site.site_code,
      site_name: site.site_name,
      type_of_digit: site.type_of_digit,
      site_grade: site.site_grade,
      regional: site.regional,
      uih_area: site.uih_area,
      district: site.district,
      province: site.province,
      latitude: Number(site.latitude),
      longitude: Number(site.longitude),
      customers: Number(site.customers || 0),
      node_equipment: site.node_equipment,
      owner: site.owner,
      ...(includeOpex ? { opex: Number(site.opex || 0) } : {}),
      remark: site.remark
    }
  };
}

async function listMod2Comments(request, env, siteId) {
  const { supabase } = await requireModuleAccess(request, env, 'mod2', 'view');
  const id = cleanMod2SiteId(siteId);
  await activeMod2Site(supabase, id);
  const result = await supabase
    .from('mod2_site_comments')
    .select('id,author_id,body,created_at,updated_at')
    .eq('site_id', id)
    .order('created_at', { ascending: false })
    .limit(100);
  if (result.error) throw result.error;
  const authorIds = [...new Set((result.data || []).map(comment => comment.author_id))];
  const profiles = await getProfiles(supabase, authorIds);
  const names = new Map(profiles.map(profile => [
    profile.id,
    profile.display_name || 'ผู้ใช้งาน'
  ]));
  return jsonResponse({
    comments: [...(result.data || [])].reverse().map(comment => ({
      id: comment.id,
      body: comment.body,
      authorName: names.get(comment.author_id) || 'ผู้ใช้งาน',
      createdAt: comment.created_at,
      updatedAt: comment.updated_at
    }))
  });
}

async function createMod2Comment(request, env, siteId) {
  const { supabase, user } = await requireModuleAccess(request, env, 'mod2', 'view');
  const id = cleanMod2SiteId(siteId);
  await activeMod2Site(supabase, id);
  const payload = await requestJson(request, 5_000);
  const body = cleanText(payload.body, 'ความคิดเห็น', 1000, true);
  const result = await supabase
    .from('mod2_site_comments')
    .insert({ site_id: id, author_id: user.id, body })
    .select('id,body,created_at,updated_at')
    .single();
  if (result.error) throw result.error;
  return jsonResponse({ comment: result.data }, 201);
}

async function adminMod2Comment(request, env, commentId, action) {
  const { supabase, user, access } = await requireModuleAccess(request, env, 'mod2', 'update');
  const id = cleanMod2CommentId(commentId);
  const existing = await supabase
    .from('mod2_site_comments')
    .select('id,site_id,author_id,body,created_at,updated_at')
    .eq('id', id)
    .maybeSingle();
  if (existing.error) throw existing.error;
  if (!existing.data) throw new HttpError(404, 'ไม่พบความคิดเห็นนี้', 'not_found');
  if (existing.data.author_id !== user.id && !isManagementRole(access.role)) {
    throw new HttpError(403, 'ไม่มีสิทธิ์แก้ไขความคิดเห็นนี้', 'permission_denied');
  }
  await activeMod2Site(supabase, existing.data.site_id);

  if (action === 'update') {
    const payload = await requestJson(request, 5_000);
    const body = cleanText(payload.body, 'ความคิดเห็น', 1000, true);
    const result = await supabase
      .from('mod2_site_comments')
      .update({ body, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('id,body,created_at,updated_at')
      .single();
    if (result.error) throw result.error;
    return jsonResponse({ comment: result.data });
  }

  const result = await supabase.from('mod2_site_comments').delete().eq('id', id);
  if (result.error) throw result.error;
  return jsonResponse({ deleted: true, id });
}

async function activeMod1Asset(request, env, rawPath) {
  await requireModuleAccess(request, env, 'mod1', 'view');
  if (request.method !== 'GET') throw new HttpError(405, 'ไม่รองรับคำขอนี้', 'method_not_allowed');
  const path = cleanMod1AssetPath(rawPath);
  const key = serviceRoleKey(env);
  const upstream = await fetch(
    `${String(env.SUPABASE_URL).replace(/\/$/, '')}/storage/v1/object/authenticated/${MOD1_ASSET_BUCKET}/${encodeStoragePath(path)}`,
    {
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        Accept: request.headers.get('Accept') || '*/*'
      }
    }
  );
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    if (upstream.status === 404) throw new HttpError(404, 'ไม่พบไฟล์ข้อมูลที่ร้องขอ', 'asset_not_found');
    throw new HttpError(502, 'อ่านไฟล์ข้อมูลกลางไม่สำเร็จ กรุณาลองใหม่', 'asset_upstream_failed');
  }

  const headers = new Headers();
  for (const name of ['Content-Type', 'Content-Length', 'Content-Encoding', 'Content-Disposition', 'ETag', 'Last-Modified']) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(upstream.body, { status: 200, headers });
}

async function activeBillingFormula(request, env, url) {
  const { supabase } = await requireModuleAccess(request, env, 'mod1', 'view');
  const code = cleanText(url.searchParams.get('code') || 'permission_fee', 'รหัสสูตร', 80, true);
  if (!/^[a-z0-9_-]+$/.test(code)) throw new HttpError(400, 'รหัสสูตรไม่ถูกต้อง', 'validation_error');
  const { data, error } = await supabase.rpc('get_active_billing_formula', { p_code: code });
  if (error) throw error;
  return jsonResponse({ formula: Array.isArray(data) ? data[0] || null : data || null });
}

async function listMod2CommentNotifications(request, env) {
  const { supabase } = await requireManager(request, env);
  const url = new URL(request.url);
  const limit = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get('limit') || '20', 10) || 20));
  const comments = await supabase
    .from('mod2_site_comments')
    .select('id,site_id,author_id,body,created_at')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (comments.error) throw comments.error;
  const rows = comments.data || [];
  const siteIds = [...new Set(rows.map(comment => comment.site_id).filter(Boolean))];
  const authorIds = [...new Set(rows.map(comment => comment.author_id).filter(Boolean))];
  const datasets = await supabase
    .from('mod2_site_datasets')
    .select('active_version_id')
    .not('active_version_id', 'is', null);
  if (datasets.error) throw datasets.error;
  const activeVersionIds = [...new Set((datasets.data || []).map(dataset => dataset.active_version_id).filter(Boolean))];
  const sites = siteIds.length && activeVersionIds.length
    ? await supabase
      .from('mod2_sites')
      .select('id,version_id,site_code,site_name,latitude,longitude,province,district')
      .in('id', siteIds)
      .in('version_id', activeVersionIds)
    : { data: [], error: null };
  if (sites.error) throw sites.error;
  const profiles = authorIds.length ? await getProfiles(supabase, authorIds) : [];
  const siteById = new Map((sites.data || []).map(site => [site.id, site]));
  const authorById = new Map(profiles.map(profile => [profile.id, profile.display_name || 'ผู้ใช้งาน']));
  return jsonResponse({
    notifications: rows
      .map(comment => {
        const site = siteById.get(comment.site_id);
        if (!site) return null;
        return {
          id: comment.id,
          siteId: site.id,
          siteCode: site.site_code || '',
          siteName: site.site_name || '',
          province: site.province || '',
          district: site.district || '',
          latitude: Number(site.latitude),
          longitude: Number(site.longitude),
          body: comment.body || '',
          authorName: authorById.get(comment.author_id) || 'ผู้ใช้งาน',
          createdAt: comment.created_at
        };
      })
      .filter(Boolean)
  });
}

async function updateMod2Site(request, env, siteId) {
  const { supabase, user, access } = await requireModuleAccess(request, env, 'mod2', 'update');
  const id = cleanMod2SiteId(siteId);
  const { site, dataset } = await activeMod2Site(supabase, id);
  const payload = await requestJson(request, 20_000);
  const latitude = Number(payload.latitude);
  const longitude = Number(payload.longitude);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new HttpError(400, 'Latitude ไม่ถูกต้อง', 'validation_error');
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new HttpError(400, 'Longitude ไม่ถูกต้อง', 'validation_error');
  }
  const customers = payload.customers === undefined ? Number(site.customers || 0) : Number(payload.customers);
  if (!Number.isSafeInteger(customers) || customers < 0) {
    throw new HttpError(400, 'จำนวนลูกค้าต้องเป็นจำนวนเต็มตั้งแต่ 0 ขึ้นไป', 'validation_error');
  }
  const opex = payload.opex === undefined ? Number(site.opex || 0) : Number(payload.opex);
  if (isManagementRole(access.role) && (!Number.isFinite(opex) || opex < 0 || opex > 999999999999.99)) {
    throw new HttpError(400, 'OPEX ไม่ถูกต้อง', 'validation_error');
  }
  const changes = {
    site_code: cleanText(payload.siteCode, ' Site Code', 100, true),
    site_name: cleanText(payload.siteName, 'ชื่อไซต์', 200) || null,
    province: cleanText(payload.province, 'จังหวัด', 200) || null,
    district: cleanText(payload.district, 'อำเภอ', 200) || null,
    regional: cleanText(payload.regional, ' Regional', 200) || null,
    uih_area: cleanText(payload.area, ' UIH Area', 200) || null,
    site_grade: cleanText(payload.grade, ' Site Grade', 200) || null,
    type_of_digit: cleanText(payload.type, ' Type of Digit', 200) || null,
    owner: cleanText(payload.owner, ' Owner', 200) || null,
    node_equipment: cleanText(payload.nodeEquipment, ' Node Equipment', 500) || null,
    customers,
    ...(isManagementRole(access.role) ? { opex } : {}),
    remark: cleanText(payload.remark, ' Remark', 2000) || null,
    latitude,
    longitude,
    geom: { type: 'Point', coordinates: [longitude, latitude] }
  };
  const result = await supabase.from('mod2_sites').update(changes).eq('id', id).select('*').single();
  if (result.error) throw result.error;
  const audit = await supabase.from('mod2_site_audit').insert({
    dataset_id: dataset.id,
    version_id: site.version_id,
    site_code: result.data.site_code,
    action: 'update',
    old_data: site,
    new_data: result.data,
    actor_id: user.id
  });
  if (audit.error) throw audit.error;
  return jsonResponse({ site: mod2SiteFeature(result.data, isManagementRole(access.role)) });
}

async function deleteMod2Site(request, env, siteId) {
  const { supabase, user } = await requireModuleAccess(request, env, 'mod2', 'update');
  const id = cleanMod2SiteId(siteId);
  const { site, dataset } = await activeMod2Site(supabase, id);
  const removal = await supabase.from('mod2_sites').delete().eq('id', id);
  if (removal.error) throw removal.error;
  const audit = await supabase.from('mod2_site_audit').insert({
    dataset_id: dataset.id,
    version_id: site.version_id,
    site_code: site.site_code,
    action: 'delete',
    old_data: site,
    actor_id: user.id
  });
  if (audit.error) throw audit.error;
  return jsonResponse({ deleted: true, id });
}

function publicMod2Version(version) {
  return { id: version.id, datasetId: version.dataset_id, versionNo: version.version_no,
    status: version.status, rawSha256: version.raw_sha256, rawSize: Number(version.raw_size || 0),
    featureCount: version.row_count || 0, newCount: version.new_count || 0,
    updatedCount: version.updated_count || 0, removedCount: version.removed_count || 0,
    unchangedCount: version.unchanged_count || 0, errorMessage: version.error_message || '',
    createdAt: version.created_at, validatedAt: version.validated_at, publishedAt: version.published_at };
}

async function listMod2Datasets(request, env) {
  const { supabase } = await requireModuleAccess(request, env, 'mod2', 'update');
  const datasets = await supabase.from('mod2_site_datasets').select('*').order('created_at');
  if (datasets.error) throw datasets.error;
  const ids = (datasets.data || []).map(row => row.id);
  const versions = ids.length ? await supabase.from('mod2_site_versions').select('*')
    .in('dataset_id', ids).order('version_no', { ascending: false }) : { data: [], error: null };
  if (versions.error) throw versions.error;
  const grouped = new Map();
  for (const version of versions.data || []) {
    if (!grouped.has(version.dataset_id)) grouped.set(version.dataset_id, []);
    grouped.get(version.dataset_id).push(publicMod2Version(version));
  }
  return jsonResponse({ datasets: (datasets.data || []).map(dataset => ({
    id: dataset.id, source: 'mod2', canonicalName: dataset.code,
    displayName: dataset.display_name, activeVersionId: dataset.active_version_id,
    createdAt: dataset.created_at, updatedAt: dataset.updated_at,
    versions: grouped.get(dataset.id) || []
  })) });
}

async function verifyStagedMod2Object(storage, path, size, sha256) {
  const mismatch = () => new HttpError(409, 'ไฟล์ที่จัดเก็บไว้ไม่ตรงกับไฟล์ที่เลือก', 'stored_file_mismatch');
  try {
    const { data, error } = await storage.download(path, {}, { cache: 'no-store' }).asStream();
    if (error) {
      // Legacy Storage may wrap object-not-found in HTTP 400; the SDK exposes the payload code and message.
      const missing = (error.status === 404 && error.statusCode === 'NoSuchKey') ||
        ([400, 404].includes(error.status) && error.statusCode === '404' && error.message === 'Object not found');
      if (missing) return false;
      throw error;
    }
    // Workers support streaming SHA-256; the Web Crypto fallback serves Node/local runtimes.
    const digestStream = typeof crypto.DigestStream === 'function' ? new crypto.DigestStream('SHA-256') : null;
    const buffer = digestStream ? null : new Uint8Array(size);
    let length = 0;
    const limit = new TransformStream({ transform(chunk, controller) {
      length += chunk.byteLength;
      if (length > size) throw mismatch();
      controller.enqueue(chunk);
    } });
    let offset = 0;
    const destination = digestStream || new WritableStream({
      write(chunk) { buffer.set(chunk, offset); offset += chunk.byteLength; }
    });
    const [, streamedDigest] = await Promise.all([data.pipeThrough(limit).pipeTo(destination), digestStream?.digest]);
    if (length !== size) throw mismatch();
    const digest = streamedDigest ?? await crypto.subtle.digest('SHA-256', buffer);
    if (Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') !== sha256) throw mismatch();
    return true;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, 'ตรวจสอบไฟล์ที่จัดเก็บไว้ไม่ได้ กรุณาลองใหม่', 'storage_unavailable');
  }
}

async function createMod2Upload(request, env) {
  const { supabase, user } = await requireModuleAccess(request, env, 'mod2', 'update');
  const payload = await requestJson(request, 30_000);
  const fileName = cleanText(payload.fileName, 'ชื่อไฟล์', 240, true).normalize('NFKC');
  if (/[\/\\\u0000-\u001f]/.test(fileName) || !/\.xlsx$/i.test(fileName)) {
    throw new HttpError(400, 'รองรับเฉพาะไฟล์ .xlsx ที่ไม่มี path', 'validation_error');
  }
  const rawSha256 = cleanSha256(payload.sha256);
  const rawSize = cleanFileSize(payload.size);
  let datasetResult = await supabase.from('mod2_site_datasets').select('*').eq('code', 'site-facility-2026').maybeSingle();
  if (datasetResult.error) throw datasetResult.error;
  if (!datasetResult.data) {
    datasetResult = await supabase.from('mod2_site_datasets')
      .insert({ code: 'site-facility-2026', display_name: 'Site Facility — Total Site' }).select('*').single();
    if (datasetResult.error) throw datasetResult.error;
  }
  const dataset = datasetResult.data;
  const duplicate = await supabase.from('mod2_site_versions')
    .select('id,version_no,status,raw_path,raw_sha256,raw_size,uploaded_by')
    .eq('dataset_id', dataset.id).eq('raw_sha256', rawSha256).maybeSingle();
  if (duplicate.error) throw duplicate.error;
  if (duplicate.data) {
    const sameOwner = duplicate.data.uploaded_by === user.id;
    const sameSize = Number(duplicate.data.raw_size || 0) === rawSize;
    const resumable = sameOwner && sameSize && duplicate.data.status === 'staging' &&
      duplicate.data.id !== dataset.active_version_id;
    if (!resumable) {
      throw new HttpError(409, `ไฟล์นี้ตรงกับเวอร์ชัน ${duplicate.data.version_no}`, 'duplicate_file');
    }
    const bucket = 'permission-out-mod2-data';
    const storage = supabase.storage.from(bucket);
    const path = duplicate.data.raw_path;
    const alreadyUploaded = await verifyStagedMod2Object(storage, path, rawSize, rawSha256);
    const readCurrentStaging = async () => {
      const [version, currentDataset] = await Promise.all([
        supabase.from('mod2_site_versions').select('id,version_no,status,raw_path,raw_sha256,raw_size,uploaded_by')
          .eq('id', duplicate.data.id).eq('dataset_id', dataset.id).maybeSingle(),
        supabase.from('mod2_site_datasets').select('active_version_id').eq('id', dataset.id).maybeSingle()
      ]);
      if (version.error || currentDataset.error) throw version.error || currentDataset.error;
      const current = version.data;
      if (!current || !currentDataset.data || currentDataset.data.active_version_id === current.id ||
          current.uploaded_by !== user.id || current.status !== 'staging' || current.raw_path !== path ||
          current.raw_sha256 !== rawSha256 || Number(current.raw_size) !== rawSize ||
          current.version_no !== duplicate.data.version_no) {
        throw new HttpError(409, 'เวอร์ชันที่กำลังนำเข้ามีการเปลี่ยนแปลง กรุณาลองใหม่', 'staging_changed');
      }
      return current;
    };
    await readCurrentStaging();
    let transfer = { alreadyUploaded: true };
    if (!alreadyUploaded) {
      const signed = await storage.createSignedUploadUrl(path, { upsert: false });
      if (signed.error || !signed.data?.token) throw signed.error || new Error('สร้าง URL อัปโหลดไม่สำเร็จ');
      transfer = { upload: { bucket, path: signed.data.path || path, token: signed.data.token } };
    }
    const audit = await supabase.from('mod2_site_audit').insert({
      dataset_id: dataset.id, version_id: duplicate.data.id, action: 'upload', actor_id: user.id,
      detail: { file_name: fileName, raw_size: rawSize, raw_sha256: rawSha256 }
    });
    if (audit.error) throw audit.error;
    return jsonResponse({ version: publicMod2Version(await readCurrentStaging()), ...transfer }, 201);
  }
  const latest = await supabase.from('mod2_site_versions').select('version_no')
    .eq('dataset_id', dataset.id).order('version_no', { ascending: false }).limit(1).maybeSingle();
  if (latest.error) throw latest.error;
  const versionNo = Number(latest.data?.version_no || 0) + 1;
  const rawPath = `site-facility-2026/v${versionNo}/${fileName}`;
  const created = await supabase.from('mod2_site_versions').insert({ dataset_id: dataset.id,
    version_no: versionNo, raw_path: rawPath, raw_sha256: rawSha256,
    raw_size: rawSize, uploaded_by: user.id }).select('*').single();
  if (created.error) throw created.error;
  // Setup failure leaves staging intact; a concurrent retry may already be using it.
  const bucket = 'permission-out-mod2-data';
  const signed = await supabase.storage.from(bucket).createSignedUploadUrl(rawPath, { upsert: false });
  if (signed.error || !signed.data?.token) throw signed.error || new Error('สร้าง URL อัปโหลดไม่สำเร็จ');
  const audit = await supabase.from('mod2_site_audit').insert({ dataset_id: dataset.id,
    version_id: created.data.id, action: 'upload', actor_id: user.id,
    detail: { file_name: fileName, raw_size: rawSize, raw_sha256: rawSha256 } });
  if (audit.error) throw audit.error;
  return jsonResponse({ version: publicMod2Version(created.data), upload: {
    bucket, path: signed.data.path || rawPath, token: signed.data.token
  } }, 201);
}

async function importMod2TotalSiteBatch(request, env, versionId) {
  const { supabase, user } = await requireModuleAccess(request, env, 'mod2', 'update');
  const payload = await requestJson(request, 8_000_000);
  if (!Array.isArray(payload.sites) || !payload.sites.length || payload.sites.length > 500) {
    throw new HttpError(400, 'หนึ่งชุดต้องมีข้อมูล 1-500 sites', 'validation_error');
  }
  const id = cleanUserId(versionId);
  const version = await supabase.from('mod2_site_versions').select('uploaded_by,status').eq('id', id).maybeSingle();
  if (version.error) throw version.error;
  if (!version.data) throw new HttpError(404, 'ไม่พบเวอร์ชัน MOD 2', 'not_found');
  if (version.data.uploaded_by !== user.id) throw new HttpError(403, 'เฉพาะเจ้าของเวอร์ชันเท่านั้นที่นำเข้าข้อมูลได้', 'forbidden');
  if (version.data.status !== 'staging') throw new HttpError(409, 'เวอร์ชันนี้ไม่อยู่ในสถานะรอนำเข้า', 'not_staging');
  const { data, error } = await supabase.rpc('import_mod2_total_sites', {
    p_version_id: id, p_sites: payload.sites });
  if (error) throw error;
  return jsonResponse({ imported: Number(data || 0) });
}

async function completeMod2Version(request, env, versionId) {
  const { supabase, user } = await requireModuleAccess(request, env, 'mod2', 'update');
  const { data, error } = await supabase.rpc('finalize_mod2_site_version', {
    p_version_id: cleanUserId(versionId), p_actor_id: user.id });
  if (error) throw error;
  return jsonResponse({ version: publicMod2Version(data) });
}

async function publishMod2Version(request, env, versionId) {
  const { supabase, user } = await requireModuleAccess(request, env, 'mod2', 'update');
  const { data, error } = await supabase.rpc('publish_mod2_site_version', {
    p_version_id: cleanUserId(versionId), p_actor_id: user.id });
  if (error) throw error;
  return jsonResponse({ version: publicMod2Version(data) });
}

async function handleAdminApi(request, env, url) {
  if (request.method === 'GET' && url.pathname === '/api/admin/users') return listAdminUsers(request, env);
  if (request.method === 'POST' && url.pathname === '/api/admin/users') return createAdminUser(request, env);
  if (request.method === 'GET' && url.pathname === '/api/admin/user-requests') return listUserCreationRequests(request, env);
  if (request.method === 'GET' && url.pathname === '/api/admin/data/datasets') return listManagedDatasets(request, env);
  if (request.method === 'POST' && url.pathname === '/api/admin/data/uploads') return createDatasetUpload(request, env);
  if (request.method === 'GET' && url.pathname === '/api/admin/mod2/datasets') return listMod2Datasets(request, env);
  if (request.method === 'POST' && url.pathname === '/api/admin/mod2/uploads') return createMod2Upload(request, env);
  const mod2VersionMatch = url.pathname.match(/^\/api\/admin\/mod2\/versions\/([^/]+)\/(sites|complete|publish)$/);
  if (mod2VersionMatch && request.method === 'POST') {
    if (mod2VersionMatch[2] === 'sites') return importMod2TotalSiteBatch(request, env, mod2VersionMatch[1]);
    if (mod2VersionMatch[2] === 'complete') return completeMod2Version(request, env, mod2VersionMatch[1]);
    if (mod2VersionMatch[2] === 'publish') return publishMod2Version(request, env, mod2VersionMatch[1]);
  }
  const dataVersionMatch = url.pathname.match(/^\/api\/admin\/data\/versions\/([^/]+)\/(features|complete|publish|fail)$/);
  if (dataVersionMatch && request.method === 'POST') {
    if (dataVersionMatch[2] === 'features') return importDatasetFeatureBatch(request, env, dataVersionMatch[1]);
    if (dataVersionMatch[2] === 'complete') return completeDatasetVersion(request, env, dataVersionMatch[1]);
    if (dataVersionMatch[2] === 'publish') return publishDatasetVersion(request, env, dataVersionMatch[1]);
    if (dataVersionMatch[2] === 'fail') return failDatasetVersion(request, env, dataVersionMatch[1]);
  }
  const match = url.pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (match && request.method === 'PATCH') return updateAdminUser(request, env, match[1]);
  if (match && request.method === 'DELETE') return deleteAdminUser(request, env, match[1]);
  const requestMatch = url.pathname.match(/^\/api\/admin\/user-requests\/([^/]+)$/);
  if (requestMatch && request.method === 'PATCH') return reviewUserCreationRequest(request, env, requestMatch[1]);
  throw new HttpError(405, 'ไม่รองรับคำขอนี้', 'method_not_allowed');
}

async function managedReferenceFeatures(request, env, url) {
  const { supabase } = await requireModuleAccess(request, env, 'mod1', 'read');
  const bbox = String(url.searchParams.get('bbox') || '').split(',').map(Number);
  if (bbox.length !== 4 || bbox.some(value => !Number.isFinite(value))) {
    throw new HttpError(400, 'bbox ต้องอยู่ในรูป minLng,minLat,maxLng,maxLat', 'validation_error');
  }
  const [minLng, minLat, maxLng, maxLat] = bbox;
  if (minLng >= maxLng || minLat >= maxLat || minLng < -180 || maxLng > 180 || minLat < -90 || maxLat > 90) {
    throw new HttpError(400, 'ขอบเขต bbox ไม่ถูกต้อง', 'validation_error');
  }
  const spanLimit = 0.5;
  if (maxLng - minLng > spanLimit || maxLat - minLat > spanLimit) {
    throw new HttpError(400, 'พื้นที่อ้างอิงต่อคำขอต้องไม่เกิน 0.5 องศา', 'bbox_too_large');
  }
  const types = new Set(String(url.searchParams.get('types') || 'road,building').split(','));
  const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 10000, 25000));
  const requestedTypes = ['road', 'building'].filter(type => types.has(type));
  const collections = await Promise.all(requestedTypes.map(async source => {
    const { data, error } = await supabase.rpc('managed_reference_features', {
      p_source: source,
      p_min_lng: minLng,
      p_min_lat: minLat,
      p_max_lng: maxLng,
      p_max_lat: maxLat,
      p_limit: limit
    });
    if (error) throw error;
    return data;
  }));
  return jsonResponse({
    type: 'FeatureCollection',
    features: collections.flatMap(collection => collection?.features || []),
    source: 'managed-private'
  });
}

async function handleDataApi(request, env, url) {
  const assetMatch = url.pathname.match(/^\/api\/data\/assets\/(.+)$/);
  if (assetMatch) return activeMod1Asset(request, env, assetMatch[1]);
  const snapshotMatch = url.pathname.match(/^\/api\/data\/snapshots\/([^/]+)\/([^/]+)\.json\.gz$/i);
  if (snapshotMatch && (request.method === 'GET' || request.method === 'HEAD')) {
    const response = await activeDatasetSnapshot(request, env, snapshotMatch[1], snapshotMatch[2].toLowerCase());
    return request.method === 'HEAD' && response.status === 200
      ? new Response(null, { status: 200, headers: response.headers }) : response;
  }
  if (url.pathname === '/api/data/billing-formula') return activeBillingFormula(request, env, url);
  if (request.method === 'GET' && url.pathname === '/api/data/catalog') return activeDatasetCatalog(request, env);
  if (request.method === 'GET' && url.pathname === '/api/data/reference') return managedReferenceFeatures(request, env, url);
  const featureMatch = url.pathname.match(/^\/api\/data\/datasets\/([^/]+)\/features$/);
  if (featureMatch && request.method === 'GET') return activeDatasetFeatures(request, env, featureMatch[1]);
  throw new HttpError(405, 'ไม่รองรับคำขอนี้', 'method_not_allowed');
}

async function handleMod2Api(request, env, url) {
  const snapshotMatch = url.pathname.match(/^\/api\/mod2\/snapshots\/([^/]+)\/(admin|viewer)\/([a-f0-9]{8})\.json\.gz$/i);
  if (snapshotMatch && (request.method === 'GET' || request.method === 'HEAD')) {
    const response = await activeMod2Snapshot(request, env, snapshotMatch[1], snapshotMatch[2].toLowerCase(), snapshotMatch[3].toLowerCase());
    return request.method === 'HEAD' && response.status === 200 ? new Response(null, { status: 200, headers: response.headers }) : response;
  }
  if (request.method === 'GET' && url.pathname === '/api/mod2/catalog') return activeMod2Catalog(request, env);
  if (request.method === 'GET' && url.pathname === '/api/mod2/sites') return activeMod2Sites(request, env);
  if (request.method === 'GET' && url.pathname === '/api/mod2/comments/notifications') return listMod2CommentNotifications(request, env);
  const commentMatch = url.pathname.match(/^\/api\/mod2\/sites\/(\d+)\/comments$/);
  if (commentMatch && request.method === 'GET') return listMod2Comments(request, env, commentMatch[1]);
  if (commentMatch && request.method === 'POST') return createMod2Comment(request, env, commentMatch[1]);
  const commentItemMatch = url.pathname.match(/^\/api\/mod2\/comments\/(\d+)$/);
  if (commentItemMatch && request.method === 'PATCH') return adminMod2Comment(request, env, commentItemMatch[1], 'update');
  if (commentItemMatch && request.method === 'DELETE') return adminMod2Comment(request, env, commentItemMatch[1], 'delete');
  const siteMatch = url.pathname.match(/^\/api\/mod2\/sites\/(\d+)$/);
  if (siteMatch && request.method === 'PATCH') return updateMod2Site(request, env, siteMatch[1]);
  if (siteMatch && request.method === 'DELETE') return deleteMod2Site(request, env, siteMatch[1]);
  throw new HttpError(405, 'ไม่รองรับคำขอนี้', 'method_not_allowed');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/bootstrap.js') {
      return new Response(`${configAssignment(env)}\n`, {
        headers: noStoreHeaders('text/javascript; charset=utf-8')
      });
    }

    if (url.pathname === '/api/health') {
      const configured = Boolean(env.SUPABASE_URL && (env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY));
      return Response.json({
        ok: configured,
        service: 'permission-out',
        version: APP_VERSION,
        supabaseConfigured: configured,
        adminApiConfigured: Boolean(configured && serviceRoleKey(env)),
        timestamp: new Date().toISOString()
      }, {
        status: configured ? 200 : 503,
        headers: noStoreHeaders('application/json; charset=utf-8')
      });
    }

    if (url.pathname.startsWith('/api/admin/')) {
      try {
        return await handleAdminApi(request, env, url);
      } catch (error) {
        const migrationMissing = ['42P01', 'PGRST205', 'PGRST202'].includes(error?.code);
        const status = migrationMissing ? 503 : error instanceof HttpError ? error.status : 500;
        const code = migrationMissing ? 'admin_migration_required' : error instanceof HttpError ? error.code : 'server_error';
        const message = migrationMissing
          ? 'ยังไม่ได้ติดตั้ง migration สำหรับศูนย์จัดการระบบใน Supabase'
          : status === 500 ? 'ระบบจัดการข้อมูลขัดข้อง กรุณาลองใหม่' : error.message;
        return jsonResponse({ error: { code, message } }, status);
      }
    }

    if (url.pathname.startsWith('/api/data/')) {
      try {
        return await handleDataApi(request, env, url);
      } catch (error) {
        const migrationMissing = ['42P01', 'PGRST205', 'PGRST202'].includes(error?.code);
        const status = migrationMissing ? 503 : error instanceof HttpError ? error.status : 500;
        const code = migrationMissing ? 'dataset_migration_required' : error instanceof HttpError ? error.code : 'server_error';
        const message = migrationMissing
          ? 'ยังไม่ได้ติดตั้ง Dataset Versioning migration ใน Supabase'
          : status === 500 ? 'โหลดข้อมูลกลางไม่สำเร็จ กรุณาลองใหม่' : error.message;
        return jsonResponse({ error: { code, message, ...(error?.retryable ? { retryable: true } : {}) } }, status);
      }
    }

    if (url.pathname.startsWith('/api/mod2/')) {
      try {
        return await handleMod2Api(request, env, url);
      } catch (error) {
        const migrationMissing = ['42P01', 'PGRST205', 'PGRST202'].includes(error?.code);
        const status = migrationMissing ? 503 : error instanceof HttpError ? error.status : 500;
        const code = migrationMissing ? 'mod2_migration_required' : error instanceof HttpError ? error.code : 'server_error';
        const message = migrationMissing
          ? 'ยังไม่ได้ติดตั้ง MOD 2 migration ใน Supabase'
          : status === 500 ? 'โหลดข้อมูล MOD 2 ไม่สำเร็จ กรุณาลองใหม่' : error.message;
        return jsonResponse({ error: { code, message, ...(error?.retryable ? { retryable: true } : {}) } }, status);
      }
    }

    const assetResponse = await env.ASSETS.fetch(request);
    if (
      ['/', '/index.html', '/mod2', '/mod2/', '/mod2/index.html', '/login', '/login/', '/login/index.html'].includes(url.pathname)
      && assetResponse.headers.get('Content-Type')?.includes('text/html')
    ) {
      const html = await assetResponse.text();
      const injected = html.replace(/<script src="\/?bootstrap\.js"><\/script>/, `<script>${configAssignment(env)}</script>`);
      const headers = new Headers(assetResponse.headers);
      headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      return new Response(injected, { status: assetResponse.status, statusText: assetResponse.statusText, headers });
    }
    return assetResponse;
  }
};
