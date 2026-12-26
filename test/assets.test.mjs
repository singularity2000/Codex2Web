import test from 'node:test';
import assert from 'node:assert/strict';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { ResourceCache, contentEncoding, pack, sendResource, workspaceHtml } from '../src/assets.mjs';

test('static resource compression coalesces reads and keeps representation-specific validators', async () => {
  const raw = Buffer.from('const useful = "repeated interface resource";\n'.repeat(400));
  let reads = 0;
  const read = async () => { reads++; return raw; };
  const cache = new ResourceCache();
  const [br, gzip, duplicate] = await Promise.all([cache.get('v1:app.js', read, 'br'), cache.get('v1:app.js', read, 'gzip'), cache.get('v1:app.js', read, 'br')]);
  assert.equal(reads, 1);
  assert.equal(br, duplicate);
  assert.deepEqual(brotliDecompressSync(br.data), raw);
  assert.deepEqual(gunzipSync(gzip.data), raw);
  assert.ok(br.data.length < raw.length / 5);
  assert.notEqual(br.etag, gzip.etag);
  await cache.get('v1:app.js', read, 'br');
  assert.equal(reads, 1);
  const headers = new Map();
  const response = { writeHead(status, value) { this.status = status; Object.entries(value).forEach(([name, v]) => headers.set(name, v)); }, end(value) { this.body = value; } };
  sendResource({ headers: { 'if-none-match': `W/${br.etag}` } }, response, br, 'text/javascript');
  assert.equal(response.status, 304); assert.equal(response.body, undefined);
  assert.equal(headers.get('Vary'), 'Accept-Encoding');
  const v2 = await cache.get('v2:app.js', async () => Buffer.from('updated'), 'br');
  assert.notEqual(v2.etag, br.etag);
});

test('resource cache is bounded and clearing cannot repopulate it with an old in-flight resource', async () => {
  const cache = new ResourceCache(8);
  await cache.get('a', async () => Buffer.from('12345'));
  await cache.get('b', async () => Buffer.from('67890'));
  assert.equal(cache.bytes, 5); assert.equal(cache.entries.size, 1);
  let finish;
  const old = cache.get('old', () => new Promise(resolve => { finish = resolve; }));
  cache.clear(); finish(Buffer.from('old')); await old;
  assert.equal(cache.entries.size, 0);
  assert.equal(cache.bytes, 0);
  assert.equal((await cache.get('large', async () => Buffer.alloc(20))).data.length, 20);
  assert.equal(cache.entries.size, 0);
});

test('encoding negotiation honours explicit exclusions and ephemeral payloads are not cached', async () => {
  assert.equal(contentEncoding('gzip, br'), 'br');
  assert.equal(contentEncoding('br;q=0, gzip;q=0.5'), 'gzip');
  assert.equal(contentEncoding('br;q=0.1, gzip;q=0.8'), 'gzip');
  assert.equal(contentEncoding('br, gzip', false), 'identity');
  assert.equal(contentEncoding('gzip;q=0'), 'identity');
  assert.equal(contentEncoding('br;q=0.5, identity;q=1'), 'identity');
  const a = await pack(Buffer.from('private session A'), 'gzip');
  const b = await pack(Buffer.from('private session B'), 'gzip');
  assert.notEqual(a.etag, b.etag);
  assert.equal(gunzipSync(b.data).toString(), 'private session B');
});

test('bootstrap preserves replacement metacharacters and installs exactly one versioned base and viewport', () => {
  const snapshot = { label: "$& $' $` </script>" };
  const page = workspaceHtml(Buffer.from('<html><head lang="en"><base href="/"><meta name="viewport" content="old"></head></html>'),
    { snapshot, app: { version: 'fixture', fingerprint: 'rev' }, version: '1', cacheVersion: '2' }).toString();
  assert.equal(page.match(/<base /g).length, 1);
  assert.equal(page.match(/name="viewport"/g).length, 1);
  assert.deepEqual(JSON.parse(/window\.__C2W_CONFIG__=(.*?);<\/script>/.exec(page)[1]).snapshot, snapshot);
});
