import assert from 'node:assert/strict'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { createCompressStream, createDecompressStream } from '../index.js'

const mib = 1024 * 1024
const inputMiB = Number(process.argv[2] ?? 1024)
assert.ok(Number.isSafeInteger(inputMiB) && inputMiB > 0, 'Expected a positive whole number of MiB')
const block = Buffer.alloc(64 * 1024, 'lz4-napi')
function* source() {
  for (let i = 0; i < inputMiB * mib; i += block.length) yield block
}

let received = 0
const sink = new Writable({
  write(chunk, encoding, callback) {
    received += chunk.length
    callback(chunk.equals(block) ? null : new Error('Unexpected decoded data'))
  },
})

const delay = monitorEventLoopDelay({ resolution: 10 })
delay.enable()
const start = performance.now()
await pipeline(
  source(),
  createCompressStream({ blockChecksums: true, contentChecksum: true }),
  createDecompressStream(),
  sink,
)
const seconds = (performance.now() - start) / 1000
delay.disable()
assert.equal(received, inputMiB * mib)

console.info({
  inputMiB,
  roundTripMiBPerSecond: Math.round(inputMiB / seconds),
  peakRSSMiB: Math.round(process.resourceUsage().maxRSS / 1024),
  p99LoopDelayMs: delay.percentile(99) / 1e6,
})
