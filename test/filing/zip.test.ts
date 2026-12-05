import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readZipEntry } from '../../src/filing/zip.ts';
import { zipOf } from './zip-build.ts';

const TEXT = 'requests '.repeat(2000);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** A one-entry archive named `a`, changed by `patch`, which gets the record offsets. */
function broken(patch: (view: DataView, at: { central: number; end: number }) => void, deflate = false) {
  const zip = zipOf([{ name: 'a', data: TEXT, deflate }]);
  const view = new DataView(zip.buffer);
  const end = zip.byteLength - 22;
  patch(view, { central: view.getUint32(end + 16, true), end });
  return zip;
}

test('stored and deflated entries are read, among others and before an archive comment', async () => {
  for (const deflate of [false, true]) {
    const zip = zipOf([{ name: 'other', data: 'x' }, { name: 'a', data: TEXT, deflate }], 'a comment');
    assert.equal(decode(await readZipEntry(zip, 'a')), TEXT);
    assert.equal(decode(await readZipEntry(zip, 'other')), 'x');
  }
});

test('an entry in a view into a larger buffer is read', async () => {
  const zip = zipOf([{ name: 'a', data: 'hello', deflate: true }]);
  const padded = new Uint8Array(zip.byteLength + 10);
  padded.set(zip, 5);
  assert.equal(decode(await readZipEntry(padded.subarray(5, 5 + zip.byteLength), 'a')), 'hello');
});

const cases: [string, () => Uint8Array, RegExp][] = [
  ['not a zip', () => new Uint8Array(40), /no end of central directory/],
  ['too short', () => new Uint8Array(3), /no end of central directory/],
  ['multi-disk', () => broken((v, { end }) => v.setUint16(end + 4, 1, true)), /multi-disk/],
  ['multi-disk directory', () => broken((v, { end }) => v.setUint16(end + 6, 1, true)), /multi-disk/],
  ['zip64 count', () => broken((v, { end }) => v.setUint16(end + 10, 0xffff, true)), /zip64 archives/],
  ['zip64 size', () => broken((v, { end }) => v.setUint32(end + 12, 0xffffffff, true)), /zip64 archives/],
  ['zip64 offset', () => broken((v, { end }) => v.setUint32(end + 16, 0xffffffff, true)), /zip64 archives/],
  ['directory out of bounds', () => broken((v, { end }) => v.setUint32(end + 12, 5000000, true)), /does not fit/],
  ['bad central signature', () => broken((v, { central }) => v.setUint32(central, 0, true)), /truncated or invalid/],
  ['more entries than listed', () => broken((v, { central, end }) => {
    v.setUint8(central + 46, 0x62);
    v.setUint16(end + 10, 2, true);
  }), /truncated or invalid/],
  ['name out of bounds', () => broken((v, { central }) => v.setUint16(central + 28, 500, true)), /does not fit/],
  ['extra out of bounds', () => broken((v, { central }) => v.setUint16(central + 30, 500, true)), /does not fit/],
  ['encrypted', () => broken((v, { central }) => v.setUint16(central + 8, 1, true)), /encrypted/],
  ['zip64 entry', () => broken((v, { central }) => v.setUint32(central + 20, 0xffffffff, true)), /zip64 entries/],
  ['zip64 entry size', () => broken((v, { central }) => v.setUint32(central + 24, 0xffffffff, true)), /zip64 entries/],
  ['zip64 entry offset', () => broken((v, { central }) => v.setUint32(central + 42, 0xffffffff, true)), /zip64 entries/],
  ['bad local header', () => broken((v) => v.setUint32(0, 0, true)), /local header/],
  ['local header out of bounds', () => broken((v, { central }) => v.setUint32(central + 42, 900000, true)), /local header/],
  ['data out of bounds', () => broken((v) => v.setUint16(28, 60000, true)), /data does not fit/],
  ['stored sizes differ', () => broken((v, { central }) => v.setUint32(central + 24, 3, true)), /sizes differ/],
  ['unknown method', () => broken((v, { central }) => v.setUint16(central + 10, 12, true)), /method 12/],
  ['not deflate data', () => broken((v, { central }) => v.setUint16(central + 10, 8, true)), /cannot inflate/],
  ['wrong inflated size', () => broken((v, { central }) => v.setUint32(central + 24, 3, true), true), /expected 3/],
  ['wrong CRC', () => broken((v, { central }) => v.setUint32(central + 16, 1, true)), /CRC-32/],
];

for (const [name, archive, expected] of cases) {
  test(`an archive that is ${name} throws`, async () => {
    await assert.rejects(readZipEntry(archive(), 'a'), expected);
  });
}

test('a missing entry throws', async () => {
  await assert.rejects(readZipEntry(zipOf([{ name: 'b', data: 'x' }]), 'a'), /no a in the archive/);
});

test('an entry larger than the limit throws, by its listed size and while it is inflated', async () => {
  const zip = zipOf([{ name: 'a', data: TEXT, deflate: true }]);
  await assert.rejects(readZipEntry(zip, 'a', 100), /larger than the 100-byte limit/);
  const lying = broken((v, { central }) => v.setUint32(central + 24, 10, true), true);
  await assert.rejects(readZipEntry(lying, 'a', 100), (error: Error) => {
    assert.match(error.message, /cannot inflate/);
    assert.match(String(error.cause), /more than 100 bytes/);
    return true;
  });
});
