'use strict';
const fs = require('fs');

// Bedrock level.dat: an 8-byte header (storage version, payload length, both int32 little-endian) followed by one
// little-endian NBT compound. Only what the portal needs: read and overwrite fixed-size top-level values in place,
// so every other byte of the file stays exactly as BDS wrote it.

const TAG = { END: 0, BYTE: 1, SHORT: 2, INT: 3, LONG: 4, FLOAT: 5, DOUBLE: 6, BYTE_ARRAY: 7, STRING: 8, LIST: 9, COMPOUND: 10, INT_ARRAY: 11, LONG_ARRAY: 12 };
const FIXED = { [TAG.BYTE]: 1, [TAG.SHORT]: 2, [TAG.INT]: 4, [TAG.LONG]: 8, [TAG.FLOAT]: 4, [TAG.DOUBLE]: 8 };
const HEADER = 8;

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.o = HEADER;
  }

  need(n) {
    if (n < 0 || this.o + n > this.buf.length) throw new Error('level.dat가 중간에 끊겨 있습니다.');
  }

  u8() {
    this.need(1);
    return this.buf.readUInt8(this.o++);
  }

  i32() {
    this.need(4);
    const v = this.buf.readInt32LE(this.o);
    this.o += 4;
    return v;
  }

  str() {
    this.need(2);
    const n = this.buf.readUInt16LE(this.o);
    this.o += 2;
    this.need(n);
    const s = this.buf.toString('utf8', this.o, this.o + n);
    this.o += n;
    return s;
  }

  skip(type, depth = 0) {
    if (depth > 64) throw new Error('level.dat 구조가 너무 깊습니다.');
    if (FIXED[type]) {
      this.need(FIXED[type]);
      this.o += FIXED[type];
    } else if (type === TAG.BYTE_ARRAY || type === TAG.INT_ARRAY || type === TAG.LONG_ARRAY) {
      const n = this.i32();
      const size = n * (type === TAG.BYTE_ARRAY ? 1 : type === TAG.INT_ARRAY ? 4 : 8);
      this.need(size);
      this.o += size;
    } else if (type === TAG.STRING) {
      this.str();
    } else if (type === TAG.LIST) {
      const itemType = this.u8();
      const n = this.i32();
      if (n > 0 && itemType === TAG.END) throw new Error('level.dat 목록 형식이 올바르지 않습니다.');
      for (let i = 0; i < n; i++) this.skip(itemType, depth + 1);
    } else if (type === TAG.COMPOUND) {
      for (let t = this.u8(); t !== TAG.END; t = this.u8()) {
        this.str();
        this.skip(t, depth + 1);
      }
    } else {
      throw new Error(`level.dat에 알 수 없는 NBT 태그(${type})가 있습니다.`);
    }
  }
}

// Map of top-level tag name → { type, offset of its value }. Throws if the file isn't a well-formed level.dat.
function topLevel(buf) {
  if (buf.length < HEADER || buf.readInt32LE(4) !== buf.length - HEADER) throw new Error('level.dat 머리글이 올바르지 않습니다.');
  const r = new Reader(buf);
  if (r.u8() !== TAG.COMPOUND) throw new Error('level.dat 형식이 올바르지 않습니다.');
  r.str();
  const tags = new Map();
  for (let t = r.u8(); t !== TAG.END; t = r.u8()) {
    const name = r.str();
    tags.set(name, { type: t, offset: r.o });
    r.skip(t);
  }
  if (r.o !== buf.length) throw new Error('level.dat 끝에 알 수 없는 데이터가 있습니다.');
  return tags;
}

function readInt(file, name) {
  const buf = fs.readFileSync(file);
  const tag = topLevel(buf).get(name);
  return tag && tag.type === TAG.INT ? buf.readInt32LE(tag.offset) : null;
}

// Sets a top-level TAG_Int that already exists. Returns the previous value, or null when the tag is missing.
// The new file replaces the old one in a single rename, so a crash can't leave a half-written level.dat.
function writeInt(file, name, value) {
  const buf = fs.readFileSync(file);
  const tag = topLevel(buf).get(name);
  if (!tag || tag.type !== TAG.INT) return null;
  const previous = buf.readInt32LE(tag.offset);
  if (previous === value) return previous;
  buf.writeInt32LE(value, tag.offset);
  const tmp = `${file}.mcf-tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
  return previous;
}

module.exports = { readInt, writeInt, topLevel };
