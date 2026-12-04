import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import {
  compress,
  uncompress,
  compressSync,
  uncompressSync,
  compressFrame,
  decompressFrame,
  compressFrameSync,
  decompressFrameSync,
} from '../index.js'

const stringToCompress = 'adewqeqweqwewleekqwoekqwoekqwpoekqwpoekqwpoekqwpoekqwpoekqwpokeeqw'
const dict = readFileSync(new URL('./dict.bin', import.meta.url))

test('compress should return smaller value', async () => {
  const before = Buffer.from(stringToCompress)
  const compressed = await compress(before)
  assert.ok(before.length > compressed.length)
  assert.ok(compressed.length !== 0)
})

test('compressFrame should return smaller value', async () => {
  const before = Buffer.from(stringToCompress)
  const compressed = await compressFrame(before)
  assert.ok(before.length > compressed.length)
  assert.ok(compressed.length !== 0)
})

test('compress decompress should work', async () => {
  const before = Buffer.from(stringToCompress)
  const compressed = await compress(before)
  assert.ok(before.length > compressed.length)
  const decompressed = await uncompress(compressed)
  assert.deepEqual(decompressed, before)
})

test('compress decompress should work with dict ', async () => {
  const before = Buffer.from(stringToCompress)
  const compressed = await compress(before, dict)
  assert.ok(before.length > compressed.length)
  const decompressed = await uncompress(compressed, dict)
  assert.deepEqual(decompressed, before)
})

test('compress decompress sync should work', () => {
  const before = Buffer.from(stringToCompress)
  const compressed = compressSync(before)
  assert.ok(before.length > compressed.length)
  const decompressed = uncompressSync(compressed)
  assert.deepEqual(decompressed, before)
})

test('compress should take all input types', async () => {
  const stringBuffer = Buffer.from(stringToCompress)
  await assert.doesNotReject(compress(stringToCompress))
  await assert.doesNotReject(compress(stringBuffer))
  await assert.doesNotReject(compress(new Uint8Array(stringBuffer)))
})

test('uncompress should take all input types', async () => {
  const compressedValue = compressSync(stringToCompress)
  await assert.doesNotReject(uncompress(compressedValue))
  await assert.doesNotReject(uncompress(new Uint8Array(compressedValue)))
})

test('compress and decompress frame should work', async () => {
  const before = Buffer.from(stringToCompress)
  const compressed = await compressFrame(before)
  assert.ok(before.length > compressed.length)
  const decompressed = await decompressFrame(compressed)
  assert.deepEqual(decompressed, before)
})

test('compressFrameSync should return smaller value', () => {
  const before = Buffer.from(stringToCompress)
  const compressed = compressFrameSync(before)
  assert.ok(before.length > compressed.length)
  assert.ok(compressed.length !== 0)
})

test('compress and decompress frame sync should work', () => {
  const before = Buffer.from(stringToCompress)
  const compressed = compressFrameSync(before)
  assert.ok(before.length > compressed.length)
  const decompressed = decompressFrameSync(compressed)
  assert.deepEqual(decompressed, before)
})

test('compressFrameSync should take all input types', () => {
  const stringBuffer = Buffer.from(stringToCompress)
  assert.doesNotThrow(() => compressFrameSync(stringToCompress))
  assert.doesNotThrow(() => compressFrameSync(stringBuffer))
  assert.doesNotThrow(() => compressFrameSync(new Uint8Array(stringBuffer)))
})

test('decompressFrameSync should take all input types', () => {
  const compressedValue = compressFrameSync(stringToCompress)
  assert.doesNotThrow(() => decompressFrameSync(compressedValue))
  assert.doesNotThrow(() => decompressFrameSync(new Uint8Array(compressedValue)))
})

test('compressFrameSync defaults to no checksums', () => {
  const before = Buffer.from(stringToCompress)
  const compressed = compressFrameSync(before)
  // FLG byte: bit 2 is content checksum, bit 4 is block checksums.
  assert.equal(compressed[4] & 0b00000100, 0)
  assert.equal(compressed[4] & 0b00010000, 0)
})

test('compressFrameSync can opt into a content checksum', () => {
  const before = Buffer.from(stringToCompress)
  const compressed = compressFrameSync(before, { contentChecksum: true })
  assert.notEqual(compressed[4] & 0b00000100, 0)

  const decompressed = decompressFrameSync(compressed)
  assert.deepEqual(decompressed, before)
})

test('compressFrameSync can opt into block checksums', () => {
  const before = Buffer.from(stringToCompress)
  const compressed = compressFrameSync(before, { blockChecksums: true })
  assert.notEqual(compressed[4] & 0b00010000, 0)

  const decompressed = decompressFrameSync(compressed)
  assert.deepEqual(decompressed, before)
})

test('a content checksum catches a corrupted frame content checksum trailer', () => {
  const before = Buffer.from(stringToCompress)
  const compressed = compressFrameSync(before, { contentChecksum: true })
  // Flip a bit in the trailing content checksum itself, so decompression
  // succeeds but the recomputed checksum won't match the (now-wrong) one
  // stored in the frame.
  compressed[compressed.length - 1] ^= 0xff
  assert.throws(() => decompressFrameSync(compressed))
})

test('compressFrame (async) can opt into a content checksum', async () => {
  const before = Buffer.from(stringToCompress)
  const compressed = await compressFrame(before, { contentChecksum: true })
  assert.notEqual(compressed[4] & 0b00000100, 0)

  const decompressed = await decompressFrame(compressed)
  assert.deepEqual(decompressed, before)
})

test('frame sync and async should produce compatible output', async () => {
  const before = Buffer.from(stringToCompress)
  const compressedSync = compressFrameSync(before)
  const compressedAsync = await compressFrame(before)

  // Both async and sync decompression should work on sync compressed data
  const decompressedSync = decompressFrameSync(compressedSync)
  const decompressedAsync = await decompressFrame(compressedSync)
  assert.deepEqual(decompressedSync, before)
  assert.deepEqual(decompressedAsync, before)

  // Both async and sync decompression should work on async compressed data
  const decompressedSync2 = decompressFrameSync(compressedAsync)
  const decompressedAsync2 = await decompressFrame(compressedAsync)
  assert.deepEqual(decompressedSync2, before)
  assert.deepEqual(decompressedAsync2, before)
})
