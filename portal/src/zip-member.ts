export function arrayBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(data.byteLength);
  new Uint8Array(copy).set(data);
  return copy;
}

export class ZipError extends Error {
  code: 'NOT_FOUND' | 'UNSAFE' | 'UNSUPPORTED' | 'MISMATCH' | 'TOO_LARGE' | 'INVALID';
  constructor(code: 'NOT_FOUND' | 'UNSAFE' | 'UNSUPPORTED' | 'MISMATCH' | 'TOO_LARGE' | 'INVALID') {
    super(code);
    this.name = 'ZipError';
    this.code = code;
  }
}

export type ByteRange = (start: number, end: number) => Promise<Uint8Array>;

export type ZipEntry = {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  externalAttributes: number;
};

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data.slice());
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function safeZipName(name: string): boolean {
  if (!name || name.length > 500 || name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false;
  return name.split('/').every(part => part.length > 0 && part !== '.' && part !== '..');
}

export function memoryRange(data: Uint8Array): ByteRange {
  return async (start, end) => {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > data.length || start > end) throw new ZipError('INVALID');
    return data.subarray(start, end);
  };
}

function readU16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function readU64(bytes: Uint8Array, offset: number): number {
  const value = readU32(bytes, offset + 4) * 0x100000000 + readU32(bytes, offset);
  if (!Number.isSafeInteger(value)) throw new ZipError('TOO_LARGE');
  return value;
}

function writeU16(view: DataView, offset: number, value: number) {
  view.setUint16(offset, value, true);
}

function writeU32(view: DataView, offset: number, value: number) {
  view.setUint32(offset, value, true);
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  try {
    const stream = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    throw new ZipError('INVALID');
  }
}

export async function readZipDirectory(size: number, read: ByteRange): Promise<Map<string, ZipEntry>> {
  if (!Number.isSafeInteger(size) || size < 22) throw new ZipError('INVALID');
  const tailLength = Math.min(size, 22 + 65535);
  const tailStart = size - tailLength;
  const tail = await read(tailStart, size);
  let eocd = -1;
  for (let index = tail.length - 22; index >= 0; index -= 1) {
    if (tail[index] !== 0x50 || tail[index + 1] !== 0x4b || tail[index + 2] !== 0x05 || tail[index + 3] !== 0x06) continue;
    if (index + 22 + readU16(tail, index + 20) === tail.length) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('INVALID');
  let entries = readU16(tail, eocd + 10);
  let directorySize = readU32(tail, eocd + 12);
  let directoryOffset = readU32(tail, eocd + 16);
  if (entries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    if (eocd < 20 || readU32(tail, eocd - 20) !== 0x07064b50) throw new ZipError('INVALID');
    const headerOffset = readU64(tail, eocd - 12);
    const header = headerOffset >= tailStart && headerOffset + 56 <= size
      ? tail.subarray(headerOffset - tailStart, headerOffset - tailStart + 56)
      : await read(headerOffset, headerOffset + 56);
    if (header.length < 56 || readU32(header, 0) !== 0x06064b50) throw new ZipError('INVALID');
    entries = readU64(header, 32);
    directorySize = readU64(header, 40);
    directoryOffset = readU64(header, 48);
  }
  if (entries > 100000 || directorySize > 32 * 1024 * 1024 || directoryOffset + directorySize > size) throw new ZipError('TOO_LARGE');
  const directory = directoryOffset >= tailStart && directoryOffset + directorySize <= size
    ? tail.subarray(directoryOffset - tailStart, directoryOffset - tailStart + directorySize)
    : await read(directoryOffset, directoryOffset + directorySize);
  const found = new Map<string, ZipEntry>();
  let offset = 0;
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > directory.length || readU32(directory, offset) !== 0x02014b50) throw new ZipError('INVALID');
    const flags = readU16(directory, offset + 8);
    const method = readU16(directory, offset + 10);
    const crc = readU32(directory, offset + 16);
    let compressedSize = readU32(directory, offset + 20);
    let uncompressedSize = readU32(directory, offset + 24);
    const nameLength = readU16(directory, offset + 28);
    const extraLength = readU16(directory, offset + 30);
    const commentLength = readU16(directory, offset + 32);
    const externalAttributes = readU32(directory, offset + 38);
    let localOffset = readU32(directory, offset + 42);
    const nameStart = offset + 46;
    if (nameStart + nameLength + extraLength + commentLength > directory.length) throw new ZipError('INVALID');
    const name = new TextDecoder().decode(directory.subarray(nameStart, nameStart + nameLength));
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      const extra = directory.subarray(nameStart + nameLength, nameStart + nameLength + extraLength);
      let cursor = 0;
      let applied = false;
      while (cursor + 4 <= extra.length) {
        const id = readU16(extra, cursor);
        const length = readU16(extra, cursor + 2);
        cursor += 4;
        if (cursor + length > extra.length) throw new ZipError('INVALID');
        if (id === 1) {
          let field = cursor;
          if (uncompressedSize === 0xffffffff) {
            uncompressedSize = readU64(extra, field);
            field += 8;
          }
          if (compressedSize === 0xffffffff) {
            compressedSize = readU64(extra, field);
            field += 8;
          }
          if (localOffset === 0xffffffff) localOffset = readU64(extra, field);
          applied = true;
        }
        cursor += length;
      }
      if (!applied) throw new ZipError('INVALID');
    }
    if (found.has(name)) throw new ZipError('INVALID');
    found.set(name, {name, method, flags, crc32: crc, compressedSize, uncompressedSize, localOffset, externalAttributes});
    offset = nameStart + nameLength + extraLength + commentLength;
  }
  if (offset !== directory.length) throw new ZipError('INVALID');
  return found;
}

async function entryData(entry: ZipEntry, read: ByteRange, maxBytes: number): Promise<Uint8Array> {
  const mode = (entry.externalAttributes >>> 16) & 0o170000;
  if (!safeZipName(entry.name) || entry.name.endsWith('/') || mode === 0o040000 || mode === 0o120000) throw new ZipError('UNSAFE');
  if ((entry.flags & 1) !== 0 || (entry.method !== 0 && entry.method !== 8)) throw new ZipError('UNSUPPORTED');
  if (entry.uncompressedSize > maxBytes || entry.compressedSize > maxBytes) throw new ZipError('TOO_LARGE');
  const local = await read(entry.localOffset, entry.localOffset + 30);
  if (local.length < 30 || readU32(local, 0) !== 0x04034b50) throw new ZipError('INVALID');
  const dataStart = entry.localOffset + 30 + readU16(local, 26) + readU16(local, 28);
  const compressed = await read(dataStart, dataStart + entry.compressedSize);
  if (compressed.byteLength !== entry.compressedSize) throw new ZipError('INVALID');
  const data = entry.method === 0 ? new Uint8Array(compressed) : await inflate(compressed);
  if (data.byteLength !== entry.uncompressedSize || crc32(data) !== entry.crc32) throw new ZipError('MISMATCH');
  return data;
}

export async function describeMember(size: number, read: ByteRange, name: string): Promise<ZipEntry> {
  if (!safeZipName(name)) throw new ZipError('UNSAFE');
  const entry = (await readZipDirectory(size, read)).get(name);
  if (!entry) throw new ZipError('NOT_FOUND');
  return entry;
}

export async function extractMember(size: number, read: ByteRange, name: string, expected?: {bytes?: number | null; sha256?: string | null}, maxBytes = 16 * 1024 * 1024): Promise<{data: Uint8Array; sha256: string}> {
  const entry = await describeMember(size, read, name);
  const data = await entryData(entry, read, maxBytes);
  const digest = await sha256Hex(data);
  if ((expected?.bytes != null && expected.bytes !== data.byteLength) || (expected?.sha256 && expected.sha256 !== digest)) throw new ZipError('MISMATCH');
  return {data, sha256: digest};
}

export function storeZip(files: {name: string; data: Uint8Array}[]): Uint8Array {
  const names = files.map(file => {
    if (!safeZipName(file.name)) throw new ZipError('UNSAFE');
    return new TextEncoder().encode(file.name);
  });
  let total = 22;
  for (let index = 0; index < files.length; index += 1) total += 30 + names[index].length + files[index].data.byteLength + 46 + names[index].length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  const locals: number[] = [];
  const crcs = files.map(file => crc32(file.data));
  let offset = 0;
  for (let index = 0; index < files.length; index += 1) {
    locals.push(offset);
    writeU32(view, offset, 0x04034b50);
    writeU16(view, offset + 4, 20);
    writeU32(view, offset + 14, crcs[index]);
    writeU32(view, offset + 18, files[index].data.byteLength);
    writeU32(view, offset + 22, files[index].data.byteLength);
    writeU16(view, offset + 26, names[index].length);
    out.set(names[index], offset + 30);
    out.set(files[index].data, offset + 30 + names[index].length);
    offset += 30 + names[index].length + files[index].data.byteLength;
  }
  const directoryStart = offset;
  for (let index = 0; index < files.length; index += 1) {
    writeU32(view, offset, 0x02014b50);
    writeU16(view, offset + 4, 20);
    writeU16(view, offset + 6, 20);
    writeU32(view, offset + 16, crcs[index]);
    writeU32(view, offset + 20, files[index].data.byteLength);
    writeU32(view, offset + 24, files[index].data.byteLength);
    writeU16(view, offset + 28, names[index].length);
    writeU32(view, offset + 42, locals[index]);
    out.set(names[index], offset + 46);
    offset += 46 + names[index].length;
  }
  writeU32(view, offset, 0x06054b50);
  writeU16(view, offset + 8, files.length);
  writeU16(view, offset + 10, files.length);
  writeU32(view, offset + 12, offset - directoryStart);
  writeU32(view, offset + 16, directoryStart);
  return out;
}
