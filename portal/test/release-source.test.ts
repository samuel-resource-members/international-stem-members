import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ZipError} from '../src/zip-member.ts';
import {storeZip} from '../src/zip-member.ts';
import {releaseMember, loopbackUpstream} from '../src/release-source.ts';

const token = 'local-test-token-not-a-secret';
const pdf = new TextEncoder().encode('%PDF-1.4\nfixture\n');

function ranged(archive: Uint8Array): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${token}`);
    const match = /bytes=(\d+)-(\d+)/.exec(headers.get('range') || '');
    assert.ok(match);
    const start = Number(match[1]);
    const end = Number(match[2]) + 1;
    return new Response(archive.subarray(start, end), {status: 206});
  };
}

test('a loopback release range carries the bearer token only in the header', async () => {
  const archive = storeZip([{name: 'questions/demo.pdf', data: pdf}]);
  const seen: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push(url);
    return ranged(archive)(input, init);
  };
  const extracted = await releaseMember(fetchImpl, {GITHUB_READ_TOKEN: token, RESOURCE_UPSTREAM: 'http://127.0.0.1:9'}, 7, archive.byteLength, 'questions/demo.pdf');
  assert.deepEqual(extracted.data, pdf);
  assert.ok(seen.every(url => url.startsWith('http://127.0.0.1:9/repos/samuel-resource-members/international-stem-members/releases/assets/7')));
  assert.equal(seen.some(url => url.includes(token)), false);
  assert.equal(loopbackUpstream('https://github.com'), null);
});

test('redirects to other hosts are refused before the token is sent there', async () => {
  const archive = storeZip([{name: 'questions/demo.pdf', data: pdf}]);
  const seen: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push(url);
    if (url.includes('evil.example')) {
      assert.equal(new Headers(init?.headers).get('authorization'), null);
      return new Response('no', {status: 200});
    }
    return new Response(null, {status: 302, headers: {Location: 'https://evil.example/file'}});
  };
  await assert.rejects(releaseMember(fetchImpl, {GITHUB_READ_TOKEN: token}, 7, archive.byteLength, 'questions/demo.pdf'), error => error instanceof ZipError);
  assert.equal(seen.some(url => url.includes('evil.example')), false);
  await assert.rejects(releaseMember(async () => new Response(null, {status: 302, headers: {Location: 'https://evil.example/file'}}), {GITHUB_READ_TOKEN: token, RESOURCE_UPSTREAM: 'http://127.0.0.1:9'}, 7, archive.byteLength, 'questions/demo.pdf'));
  assert.equal(archive.byteLength > 0, true);
});
