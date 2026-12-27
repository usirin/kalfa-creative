import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blocks, extract, validateGroup } from '../src/taps.mjs'

// A block size deliberately incommensurate with a 120 BPM beat. Keep a
// phase-inverted right channel so a mono collapse fails byte-for-byte.
const rate = 8000, bpm = 120, packetFrames = 937
const source = Buffer.alloc(16000 * 8)
for (let i = 0; i < 16000; ++i) {
  source.writeFloatLE(i / 16000, i * 8)
  source.writeFloatLE(-i / 16000, i * 8 + 4)
}
function packets() {
  const wire = []
  for (let i = 0; i < 16000; i += packetFrames) {
    const data = source.subarray(i * 8, (i + packetFrames) * 8)
    const h = Buffer.alloc(48)
    h.write('KTP1'); h.writeUInt32LE(wire.length, 4); h.writeUInt32LE(data.length / 8, 8)
    h.writeUInt32LE(3, 12); h.writeDoubleLE(rate, 16); h.writeDoubleLE(bpm * i / (60 * rate), 24)
    h.writeDoubleLE(bpm, 32); h.writeDoubleLE(i + 98765, 40)
    wire.push(Buffer.concat([h, data]))
  }
  return wire
}
const request = { startBeat: .5, beats: 2 }
const pull = data => extract(blocks(data), request)

test('uneven packet boundaries, exact first and last sample, no stereo collapse', async () => {
  const p = Buffer.concat(packets())
  const take = await pull([p.subarray(0, 7), p.subarray(7, 57), p.subarray(57)])
  assert.equal(take.frames, 8000)
  assert.equal(take.sample, 100765)
  assert.deepEqual(take.wav.subarray(44), source.subarray(2000 * 8, 10000 * 8))
  assert.equal((await pull(packets())).fingerprint, take.fingerprint)
})

test('reject a seek-and-return even if endpoints agree, lost packet, wrap, partial end and silent take', async () => {
  for (const [mutate, reason] of [
    [p => p[7].writeDoubleLE(1.8, 24), /clock/],
    [p => p[7].writeDoubleLE(0, 40), /clock/],
    [p => p[7].writeDoubleLE(119, 32), /tempo/],
    [p => p[7].writeUInt32LE(2, 12), /stopped/],
    [p => p[7].writeUInt32LE(1, 12), /unavailable/],
    [p => p[7].writeFloatLE(NaN, 80), /sample/],
    [p => p.splice(5, 1), /Lost/],
    [p => p.splice(10), /closed/],
    [p => p.forEach(b => b.fill(0, 48)), /Silent/],
    [p => p[1].writeUInt32LE(99999999, 8), /packet/],
  ]) {
    const p = packets(); mutate(p)
    await assert.rejects(pull(p), reason)
  }
})

test('wait for start, never patch a late start with silence, enforce shared clock and memory limits', async () => {
  const p = packets()
  p[0].writeUInt32LE(0, 12)
  const t = await pull(p)
  p[1].writeUInt32LE(0, 12); p[2].writeUInt32LE(0, 12)
  await assert.rejects(pull(p), /Missed/)
  await assert.rejects(extract(blocks(packets()), request, 128), /shorter/)
  assert.throws(() => validateGroup([t, { ...t, sample: t.sample + 1 }]), /sample/)
  assert.throws(() => validateGroup([t, { ...t, pid: 9834 }]), /pid/)
  assert.equal(validateGroup([t, { ...t, id: '211111' }]).length, 2)
})
