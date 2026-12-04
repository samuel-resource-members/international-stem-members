import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {ZipError, extractMember, memoryRange, storeZip} from '../src/zip-member.ts';

const pdf = new TextEncoder().encode('%PDF-1.4\nfixture\n');

function pythonZip(script: string): Uint8Array {
  const raw = execFileSync('python3', ['-c', script], {encoding: 'buffer'});
  return new Uint8Array(raw);
}

test('stored and deflated members round-trip with digests', async () => {
  const stored = storeZip([{name: 'questions/demo.pdf', data: pdf}]);
  const extracted = await extractMember(stored.byteLength, memoryRange(stored), 'questions/demo.pdf');
  assert.equal(new TextDecoder().decode(extracted.data), '%PDF-1.4\nfixture\n');
  const deflated = pythonZip(`
import io, sys, zipfile
buf = io.BytesIO()
with zipfile.ZipFile(buf, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('questions/demo.pdf', b'%PDF-1.4\\nfixture\\n')
sys.stdout.buffer.write(buf.getvalue())
`);
  const inflated = await extractMember(deflated.byteLength, memoryRange(deflated), 'questions/demo.pdf', {bytes: pdf.byteLength, sha256: extracted.sha256});
  assert.deepEqual(inflated.data, pdf);
});

test('zip64 local offsets and unsafe names are rejected', async () => {
  const zipped = pythonZip(`
import io, sys, zipfile
buf = io.BytesIO()
with zipfile.ZipFile(buf, 'w', compression=zipfile.ZIP_STORED, allowZip64=True) as archive:
    with archive.open('notes/demo.txt', 'w', force_zip64=True) as member:
        member.write(b'abcd')
sys.stdout.buffer.write(buf.getvalue())
`);
  const extracted = await extractMember(zipped.byteLength, memoryRange(zipped), 'notes/demo.txt');
  assert.equal(new TextDecoder().decode(extracted.data), 'abcd');
  await assert.rejects(extractMember(zipped.byteLength, memoryRange(zipped), '../secret.txt'), (error: unknown) => error instanceof ZipError && error.code === 'UNSAFE');
  await assert.rejects(extractMember(zipped.byteLength, memoryRange(zipped), 'notes/missing.txt'), (error: unknown) => error instanceof ZipError && error.code === 'NOT_FOUND');
});

test('a digest mismatch does not return the member', async () => {
  const stored = storeZip([{name: 'questions/demo.pdf', data: pdf}]);
  await assert.rejects(extractMember(stored.byteLength, memoryRange(stored), 'questions/demo.pdf', {sha256: 'a'.repeat(64)}), (error: unknown) => error instanceof ZipError && error.code === 'MISMATCH');
});
