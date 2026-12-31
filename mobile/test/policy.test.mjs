import test from 'node:test';
import assert from 'node:assert/strict';
import { begin, result, serverOrigin } from '../src/policy.mjs';

test('connect only to a server root, never a page, credentials or cleartext LAN', () => {
  assert.equal(serverOrigin(' Notes.Example:8443/ '), 'https://notes.example:8443');
  assert.equal(serverOrigin('http://localhost:43987'), 'http://localhost:43987');
  for (const url of ['file:///x', 'data:,x', 'http://10.0.0.1', 'http://localhost.example',
    'https://me:x@notes.example/', 'https://notes.example/p/1', 'https://notes.example?invite', '']) {
    assert.equal(serverOrigin(url), null);
  }
});

test('sign-in is tied to a single server, request, scheme and time window', async () => {
  const origin = 'https://notes.example';
  const req = await begin(origin);
  assert.ok(!req.url.includes(req.verifier));
  assert.equal(new URL(req.url).searchParams.get('challenge').length, 43);
  const code = 'a'.repeat(43);
  const url = 'so.literacy.mobile://signin?state=' + req.state + '&code=' + code;
  assert.deepEqual(result(url, req, origin), { code, verifier:req.verifier });
  assert.equal(result(url, req, origin + ':9000'), null);
  assert.equal(result(url, await begin(origin), origin), null);
  assert.equal(result(url, { ...req, expires: 0 }, origin), null);
  for (const input of [url + '&code=x', url + '#test', url.replace('signin', 'other'), url.replace(code, 'bad')]) {
    assert.equal(result(input, req, origin), null);
  }
});
