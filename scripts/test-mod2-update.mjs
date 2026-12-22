import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const [html, mod2, users, data, worker] = await Promise.all([
  readFile(new URL('../mod2.html', import.meta.url), 'utf8'),
  readFile(new URL('../mod2.js', import.meta.url), 'utf8'),
  readFile(new URL('../admin-users.js', import.meta.url), 'utf8'),
  readFile(new URL('../admin-data.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/worker.js', import.meta.url), 'utf8')
]);

assert.match(html, /<script src="\/vendor\/jszip\.min\.js"><\/script>/, 'MOD2 must load JSZip for Total Site XLSX');
assert.match(html, /<script src="\/admin-data\.js[^>]*><\/script>/, 'MOD2 must load the shared data manager');
assert.match(users, /canAccessModule\?\.\('mod2', 'update'\)/, 'MOD2 management entry must check MOD2 update permission');
assert.match(data, /source === 'mod2' \? 'mod2' : 'mod1'/, 'data manager must map MOD2 to its own permission');
assert.doesNotMatch(worker, /mod2_site_versions'\)\.delete\(/, 'failed MOD2 setup must keep staging retryable');
assert.match(data, /sourceHeaders\.slice\(0, 70\)/, 'Total Site parser must preserve the first 70 source columns');
assert.match(data, /duplicateHeader/, 'Total Site parser must reject duplicate headers');
assert.match(data, /sourceHeaders\.slice\(70\)\.some\(Boolean\)/, 'Total Site parser must reject extra headers');

const modulePermissions = mod2.match(/function modulePermissions\(profile = state\.profile\) \{[\s\S]*?\n  \}/)?.[0];
const canAccessModule = mod2.match(/function canAccessModule\(moduleKey, action = 'view'\) \{[\s\S]*?\n  \}/)?.[0];
assert.ok(modulePermissions && canAccessModule, 'MOD2 permission functions must be present');
const permissionContext = vm.createContext({
  MODULES: [{ key: 'mod1' }, { key: 'mod2' }],
  state: { profile: null }
});
vm.runInContext(`${modulePermissions}\n${canAccessModule}`, permissionContext);
const access = profile => {
  permissionContext.state.profile = profile;
  return {
    mod1: permissionContext.canAccessModule('mod1', 'update'),
    mod2: permissionContext.canAccessModule('mod2', 'update')
  };
};
assert.deepEqual(access({ role: 'user', permissions: { mod2: { view: true, update: true } } }), { mod1: false, mod2: true }, 'MOD2 update must open only MOD2');
assert.deepEqual(access({ role: 'user', permissions: { mod1: { view: true, update: true } } }), { mod1: true, mod2: false }, 'MOD1 update must not open MOD2');
assert.deepEqual(access({ role: 'user', permissions: { mod2: { view: true, update: false } } }), { mod1: false, mod2: false }, 'viewer/update-denied must be rejected');
assert.deepEqual(access({ role: 'admin', permissions: {} }), { mod1: true, mod2: true }, 'existing admin access must remain');
assert.deepEqual(access({ role: 'user', permissions: { mod2: { view: false, update: true } } }), { mod1: false, mod2: false }, 'update without view must not add access');
assert.match(data, /canUpdateSource\(dataset\.source\)/, 'dataset rendering must enforce source permission');
assert.match(data, /canUpdateSource\(source\)/, 'upload must enforce source permission before request');
assert.match(data, /if \(!canUpdateSource\(key\)\) continue;/, 'file picker must hide sources without update permission');

const showAccountStart = mod2.indexOf('  function showAccount()');
const showAccountEnd = mod2.indexOf('  async function authenticatedFetch(');
const showAccount = showAccountStart >= 0 && showAccountEnd > showAccountStart
  ? mod2.slice(showAccountStart, showAccountEnd)
  : '';
assert.ok(showAccount, 'showAccount must be available for account-menu regression');
assert.match(showAccount, /canAccessModule\('mod2', 'update'\)/, 'account menu must gate MOD2 data management by MOD2 update');
assert.match(showAccount, /permissionOutOpenAdminData\?\.\(\)/, 'account menu must call the real data manager opener');

function makeNode(tag) {
  return {
    tag,
    children: [],
    style: {},
    textContent: '',
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); },
    addEventListener(type, handler) { this[type] = handler; }
  };
}
function renderAccount(profile) {
  let rendered;
  let opened = 0;
  const modalBackdrop = {
    attributes: new Map(),
    setAttribute(name, value) { this.attributes.set(name, value); },
    getAttribute(name) { return this.attributes.get(name) || null; },
    removeAttribute(name) { this.attributes.delete(name); }
  };
  const context = vm.createContext({
    MODULES: [{ key: 'mod1' }, { key: 'mod2' }],
    state: { user: { email: 'fixture@example.invalid' }, profile },
    document: { createElement: makeNode, querySelector: () => null },
    window: { permissionOutOpenAdminData: () => { opened += 1; } },
    elements: { modalBackdrop },
    isAdmin: () => profile.role === 'admin',
    roleLabel: role => role,
    openModal: (_title, _subtitle, content) => { rendered = content; },
    client: { auth: { signOut: async () => {} } },
    closeModal: () => {},
    broadcastEpochSignal: () => {},
    clearUiStorage: () => {},
    showAuth: () => {}
  });
  vm.runInContext(`${modulePermissions}\n${canAccessModule}\n${showAccount}\nshowAccount();`, context);
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  const buttons = flatten(rendered).filter(node => node.tag === 'button');
  const manage = buttons.find(button => /จัดการข้อมูล MOD 2/.test(button.textContent));
  manage?.click();
  return { buttons: buttons.map(button => button.textContent), opened, returnFocus: modalBackdrop.getAttribute('data-return-focus') };
}
const mod2Manager = renderAccount({ role: 'user', permissions: { mod2: { view: true, update: true } } });
assert.deepEqual(mod2Manager.opened, 1, 'MOD2 updater must open data manager from account menu');
assert.equal(mod2Manager.returnFocus, 'accountBtn', 'MOD2 data manager must restore focus to account button');
assert.equal(renderAccount({ role: 'user', permissions: { mod2: { view: true, update: false } } }).opened, 0, 'viewer must not get data manager button');
assert.equal(renderAccount({ role: 'user', permissions: { mod1: { view: true, update: true } } }).opened, 0, 'MOD1-only updater must not get MOD2 data manager button');
assert.equal(renderAccount({ role: 'admin', permissions: {} }).opened, 0, 'admin center remains separate from MOD2 data manager shortcut');

console.log('MOD2 update regression contract passed');
