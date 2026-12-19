import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { buffer } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { FrameStream } from '../bindings.js'
import { compressFrameSync, createCompressStream, createDecompressStream, decompressFrameSync } from '../index.js'

const blockSize = 64 * 1024
const checksums = { contentChecksum: true, blockChecksums: true }

function decode(...chunks) {
  return pipeline(chunks, createDecompressStream(), buffer)
}

test('a full block crosses both transforms before the writer ends', { timeout: 5000 }, async () => {
  const encoder = createCompressStream(checksums)
  const decoder = encoder.pipe(createDecompressStream())
  const first = once(decoder, 'data')
  const block = Buffer.alloc(blockSize, 42)
  encoder.write(block)
  const [output] = await first
  assert.deepEqual(output, block)
  const rest = buffer(decoder)
  encoder.end('tail')
  assert.equal((await rest).toString(), 'tail')
})

test('stream encoder produces one frame compatible with the buffer API', async () => {
  const chunks = [randomBytes(3), randomBytes(2 * blockSize), Buffer.alloc(blockSize - 3)]
  const encoded = await pipeline(chunks, createCompressStream(checksums), buffer)
  assert.equal(encoded[4] & 0x14, 0x14)
  assert.deepEqual(decompressFrameSync(encoded), Buffer.concat(chunks))
  assert.deepEqual(await decode(encoded), Buffer.concat(chunks))
})

test('empty input produces a complete empty frame and decoder accepts empty input', async () => {
  const frame = await pipeline([], createCompressStream(), buffer)
  assert.deepEqual(frame, compressFrameSync(Buffer.alloc(0)))
  assert.equal((await decode(frame)).length, 0)
  assert.equal((await decode()).length, 0)
  assert.equal((await decode(Buffer.alloc(0))).length, 0)
})

test('an empty uncompressed block does not end a frame', async () => {
  const frame = compressFrameSync('after empty block')
  const emptyBlock = Buffer.from([0, 0, 0, 0x80])
  const output = await decode(frame.subarray(0, 7), emptyBlock, frame.subarray(7))
  assert.equal(output.toString(), 'after empty block')
})

test('decoder handles one-byte writes, linked blocks, content size and checksums', async () => {
  // Generated with lz4 --single-thread -B32 -BD -BX --content-size
  const frame = Buffer.from(
    '04224d185c4080000000000000003c1a000000f701303132333435363738' +
      '3961626364656610005062636465665796a3220a0000000f200008506263' +
      '6465663b42be9b0a0000000f2000085062636465663b42be9b0a0000000f' +
      '2000085062636465663b42be9b000000002c60302a',
    'hex',
  )
  const output = await decode(...Array.from(frame, (byte) => Buffer.from([byte])))
  assert.equal(output.toString(), '0123456789abcdef'.repeat(8))
})

test('decoder resets between consecutive frames even within a single write', async () => {
  const first = compressFrameSync('first', checksums)
  const second = compressFrameSync(randomBytes(blockSize + 1))
  const joined = Buffer.concat([first, compressFrameSync(''), second])
  assert.deepEqual(await decode(joined), Buffer.concat([Buffer.from('first'), decompressFrameSync(second)]))
})

test('decoder rejects all truncated prefixes, including missing end markers', async () => {
  const frame = compressFrameSync('test', checksums)
  for (let i = 1; i < frame.length; i++) {
    await assert.rejects(decode(frame.subarray(0, i)), /truncated/i)
  }
  await assert.rejects(decode(frame, frame.subarray(0, 1)), /truncated/i)
})

test('decoder rejects invalid magic, bad header bits, oversized blocks and damaged checksums', async () => {
  const frame = compressFrameSync('test', checksums)
  for (const index of [0, 6, frame.length - 9, frame.length - 1]) {
    const broken = Buffer.from(frame)
    broken[index] ^= 0xff
    await assert.rejects(decode(broken))
  }
  const badVersion = Buffer.from(frame.subarray(0, 7))
  badVersion[4] &= 0x3f
  await assert.rejects(decode(badVersion), /version/i)

  const reservedFlag = Buffer.from(frame.subarray(0, 7))
  reservedFlag[4] |= 0x02
  await assert.rejects(decode(reservedFlag), /header/i)

  const reservedBd = Buffer.from(frame.subarray(0, 7))
  reservedBd[5] |= 0x80
  await assert.rejects(decode(reservedBd), /header/i)

  const header = Buffer.from(frame.subarray(0, 11))
  header.writeUInt32LE(0x7fffffff, 7)
  await assert.rejects(decode(header), /exceeds/)
})

test('decoder pauses within a highly compressed write and resumes on demand', async () => {
  const input = Buffer.alloc(64 * blockSize)
  const frame = await pipeline([input], createCompressStream(), buffer)
  const decoder = createDecompressStream()
  decoder.end(frame)
  await once(decoder, 'readable')
  await delay(25)
  assert.ok(decoder.readableLength <= Math.max(decoder.readableHighWaterMark, blockSize))
  assert.deepEqual(await buffer(decoder), input)
})

test('destroy releases a decoder waiting for a reader', async () => {
  const frame = await pipeline([Buffer.alloc(4 * blockSize)], createCompressStream(), buffer)
  const decoder = createDecompressStream()
  decoder.write(frame)
  await once(decoder, 'readable')
  const closed = once(decoder, 'close')
  decoder.destroy()
  await closed
})

test('transforms forward TransformOptions such as highWaterMark and signal', async () => {
  const encoder = createCompressStream({ contentChecksum: true, highWaterMark: 128 * 1024 })
  assert.equal(encoder.readableHighWaterMark, 128 * 1024)
  assert.equal(encoder.writableHighWaterMark, 128 * 1024)
  const encoded = await pipeline(['hello'], encoder, buffer)
  assert.equal(encoded[4] & 0x04, 0x04)

  const controller = new AbortController()
  const decoder = createDecompressStream({ highWaterMark: 256 * 1024, signal: controller.signal })
  assert.equal(decoder.readableHighWaterMark, 256 * 1024)
  const errored = once(decoder, 'error')
  controller.abort()
  const [err] = await errored
  assert.equal(err.name, 'AbortError')

  const preAborted = new AbortController()
  preAborted.abort()
  for (const create of [createCompressStream, createDecompressStream]) {
    const abortedStream = create({ signal: preAborted.signal })
    assert.equal(abortedStream.destroyed, true)
    const [abortErr] = await once(abortedStream, 'error')
    assert.equal(abortErr.name, 'AbortError')
  }
})

test('object mode rejects chunks that are not binary or strings', async () => {
  for (const create of [createCompressStream, createDecompressStream]) {
    for (const chunk of [new Uint8Array([1, 2, 3]).buffer, 12345, { length: 3 }]) {
      const stream = create({ writableObjectMode: true })
      const errored = once(stream, 'error')
      stream.write(chunk)
      const [err] = await errored
      assert.equal(err.name, 'TypeError')
    }
  }

  const encoder = createCompressStream({ writableObjectMode: true })
  const encoded = buffer(encoder)
  encoder.write(new Uint8Array([104, 105]))
  encoder.end('!')
  assert.equal(decompressFrameSync(await encoded).toString(), 'hi!')
})

test('FrameStream handles zero-byte updates and releases state on close()', async () => {
  const frame = compressFrameSync('ok')
  const stream = new FrameStream(false)
  let offset = 0
  while (offset < frame.length) {
    const { consumed } = await stream.update(frame.subarray(offset))
    offset += consumed
  }
  const emptyStep = await stream.update(Buffer.alloc(0))
  assert.equal(emptyStep.consumed, 0)
  assert.equal(emptyStep.output.length, 0)
  const flushed = await stream.update()
  assert.equal(flushed.output.length, 0)

  const closable = new FrameStream(true)
  closable.close()
  await assert.rejects(closable.update(Buffer.from('after close')), /closed/i)
})
