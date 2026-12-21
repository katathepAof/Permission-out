import assert from 'node:assert/strict';

const fields = ['site_code', 'site_name', 'type_of_digit', 'site_grade', 'regional', 'uih_area', 'district', 'province', 'latitude', 'longitude', 'customers', 'node_equipment', 'owner', 'opex', 'remark'];
function makeSnapshot(versionId, rows, audience) {
  const props = rows.map(row => Object.fromEntries(fields.filter(key => audience === 'admin' || key !== 'opex').filter(key => row[key] !== null && row[key] !== undefined).map(key => [key, row[key]])));
  const keys = [...new Set(props.flatMap(item => Object.keys(item)))].sort();
  const indexes = new Map(keys.map((key, index) => [key, index]));
  return { schema: 1, kind: 'mod2', versionId, count: rows.length, keys, rows: rows.map((row, index) => [row.id, row.source_index, row.site_code, row.site_name, row.latitude, row.longitude, Object.entries(props[index]).map(([key, value]) => [indexes.get(key), value])]) };
}
function toSite(snapshot, row) {
  const properties = Object.fromEntries(row[6].map(([index, value]) => [snapshot.keys[index], value]));
  return { id: row[0], siteCode: properties.site_code, siteName: properties.site_name, latitude: Number(properties.latitude), longitude: Number(properties.longitude), opexYearly: Number(properties.opex || 0) };
}
const rows = [{ id: 7, source_index: 0, site_code: 'S-7', site_name: 'Alpha', latitude: 13.7, longitude: 100.5, customers: 2, opex: 1200, remark: 'ok' }];
const viewer = makeSnapshot('v1', rows, 'viewer');
const admin = makeSnapshot('v1', rows, 'admin');
assert.equal(viewer.kind, 'mod2');
assert.equal(viewer.rows.length, 1);
assert.equal(viewer.keys.includes('opex'), false);
assert.equal(admin.keys.includes('opex'), true);
assert.deepEqual(toSite(admin, admin.rows[0]), { id: 7, siteCode: 'S-7', siteName: 'Alpha', latitude: 13.7, longitude: 100.5, opexYearly: 1200 });
console.log('MOD2 snapshot converter parity passed; viewer opex redaction and admin completeness passed');
