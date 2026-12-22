import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const origin = 'https://fixture.invalid';
const pathOf = key => new URL(key.url || key, origin).pathname;
const old = 'permission-out-v149-mod1-perf2d';
const data = new Map([[old, new Map([['/mod2/', 'stale'], ['/', 'MOD1 cached']])]]);
const listeners = {};
let online = true;
let fetchCache;
const cacheApi = {
  async open(name) {
    if (!data.has(name)) data.set(name, new Map());
    const entries = data.get(name);
    return {
      async addAll(keys) { for (const key of keys) entries.set(pathOf(key), 'precache'); },
      async put(key, response) { entries.set(pathOf(key), await response.text()); }
    };
  },
  async keys() { return [...data.keys()]; },
  async delete(name) { return data.delete(name); },
  async match(key) {
    for (const entries of data.values()) {
      if (entries.has(pathOf(key))) return new Response(entries.get(pathOf(key)));
    }
  }
};
vm.runInNewContext(await readFile(new URL('../sw.js', import.meta.url), 'utf8'), {
  self: { location: { origin }, addEventListener(type, fn) { listeners[type] = fn; }, skipWaiting() {}, clients: { claim() {} } },
  caches: cacheApi, URL, Response,
  async fetch(request, options) {
    fetchCache = options?.cache;
    if (!online) throw new TypeError('offline fixture');
    return new Response(pathOf(request).startsWith('/mod2') ? 'MOD2 with manager' : 'MOD1 fresh');
  }
});
async function navigate(path) {
  let response;
  const work = [];
  listeners.fetch({ request: { url: origin + path, method: 'GET', mode: 'navigate' },
    respondWith(value) { response = value; }, waitUntil(value) { work.push(value); } });
  const text = await (await response).text();
  await Promise.all(work);
  return text;
}
assert.equal(await navigate('/mod2/?role=fixture'), 'MOD2 with manager', 'first online MOD2 navigation must not return old cached HTML');
assert.equal(fetchCache, 'no-store', 'the HTTP cache must not supply stale MOD2 HTML');
assert.equal(await navigate('/'), 'MOD1 cached', 'MOD1 remains cache-first');
for (const event of ['install', 'activate']) {
  let pending;
  listeners[event]({ waitUntil(value) { pending = value; } });
  await pending;
}
assert.equal(data.has(old), false, 'activated service worker retires the old cache');
assert.equal(await navigate('/mod2/'), 'MOD2 with manager');
online = false;
assert.equal(await navigate('/mod2/'), 'MOD2 with manager', 'offline MOD2 keeps fallback');
assert.equal(await navigate('/'), 'precache', 'offline MOD1 keeps fallback');
console.log('MOD2 SW: legacy-cache first online navigation, HTTP cache bypass, activation, offline and MOD1 verified');
