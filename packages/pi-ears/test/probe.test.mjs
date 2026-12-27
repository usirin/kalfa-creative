import assert from 'node:assert/strict'
import { test } from 'node:test'
import { makeProbe } from '../src/probe.mjs'

// Count audible regions in 10 ms windows, independently of the generator's timing.
function countBursts(wav) {
  const frames = wav.readUInt32LE(24) / 100
  let count = 0
  let active = false
  for (let offset = 44; offset < wav.length; offset += 2 * frames) {
    let peak = 0
    for (let i = 0; i < frames; i++) {
      peak = Math.max(peak, Math.abs(wav.readInt16LE(offset + 2 * i)))
    }
    if (!active && peak > 1000) count++
    active = peak > 1000
  }
  return count
}

test('the answer changes the sound, not the WAV header or duration', () => {
  const header = makeProbe(2).wav.subarray(0, 44)
  for (const n of [2, 3, 4, 5, 6, 2]) {
    const { wav, count } = makeProbe(n)
    assert.deepEqual(wav.subarray(0, 44), header)
    assert.equal(wav.length, wav.readUInt32LE(40) + 44)
    assert.equal(count, n)
    assert.equal(countBursts(wav), n)
    wav.fill(0, 44)
    assert.equal(countBursts(wav), 0)
  }
})

test('unsupported counts cannot silently truncate a probe', () => {
  for (const n of [1, 2.5, 7, NaN]) assert.throws(() => makeProbe(n), RangeError)
})
