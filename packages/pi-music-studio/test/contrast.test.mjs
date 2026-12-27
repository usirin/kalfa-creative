import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contrast } from '../src/contrast.mjs'

// Synthetic two-second phrase. Independent oscillator phases, per-hit timing
// jitter and opposite channel polarity exercise energy (not waveform) matching.
function render(seed, { gain = 1, jitter = 0, line = 480, hit = false, dip = false,
  channels = 2, rate = 24000, frames = 2 * rate, bits = 32, float = true } = {}) {
  const stride = channels * bits / 8
  const wav = Buffer.alloc(44 + frames * stride)
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(float ? 3 : 1, 20); wav.writeUInt16LE(channels, 22)
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * stride, 28); wav.writeUInt16LE(stride, 32)
  wav.writeUInt16LE(bits, 34); wav.write('data', 36); wav.writeUInt32LE(frames * stride, 40)
  for (let i = 0; i < frames; i++) {
    const t = i / rate
    const beat = Math.floor(t * 4), age = t - beat / 4 - 0.05 - (beat % 2 ? jitter : -jitter) / 1000
    const note = age > 0 && age < 0.12 ? 0.3 * Math.sin(2 * Math.PI * line * age + seed * 1.73) : 0
    const bass = hit && t >= 1.22 && t < 1.32 ? 0.45 * Math.sin(2 * Math.PI * 72 * t) : 0
    const bed = 0.13 * Math.sin(2 * Math.PI * 193 * t + seed * 2.51) + 0.06 * Math.sin(2 * Math.PI * 2800 * t - seed)
    const value = (note + bed + bass) * gain * (dip && t > 1.5 && t < 1.9 ? 0.35 : 1)
    for (let c = 0; c < channels; c++) {
      const x = c ? -value : value, offset = 44 + i * stride + c * bits / 8
      if (float) wav.writeFloatLE(x, offset)
      else wav.writeIntLE(Math.round(x * 2 ** (bits - 1)), offset, bits / 8)
    }
  }
  return wav
}

const repeats = [render(0, { jitter: -20 }), render(1, { jitter: 4 }), render(2, { jitter: 17 })]
function check(baseline, candidate, expected) {
  const result = contrast(baseline, candidate)
  const json = JSON.stringify(result)
  assert.ok(Buffer.byteLength(json) <= 4096)
  assert.deepEqual(JSON.parse(json), result)
  assert.equal(result.change, expected, json)
  assert.equal(result.repeatability.stable, expected !== 'inconclusive')
  return result
}

test('contrast: independent phases and ±20 ms jitter stay within repeatability', () => {
  check(repeats, render(3, { jitter: 20 }), 'within-repeatability')
  const early = [0, 1, 2].map(seed => render(seed, { jitter: -20 }))
  check(early, render(4, { jitter: 20 }), 'within-repeatability')
})

test('contrast: a whole-take gain shift survives phase, jitter and PCM encoding differences', () => {
  const result = check(repeats, render(4, { gain: 0.5, jitter: -14, bits: 24, float: false }), 'gain-only')
  assert.ok(Math.abs(result.gainDb + 6.02) < 0.05)
  assert.ok(result.listen.outsideRepeatsDb <= result.listen.toleranceDb)
})

test('contrast: measured repeat scatter widens the gain tolerance for mono integer PCM', () => {
  const mono = (seed, gain, bits = 16) => render(seed, { channels: 1, rate: 16000, bits, float: false, gain })
  const a = mono(0, 1), b = mono(1, 1), candidate = mono(3, 1.1, 32)
  const tight = check([a, b, mono(2, 1)], candidate, 'gain-only')
  const wider = check([a, b, mono(2, 0.9)], candidate, 'within-repeatability')
  assert.ok(wider.repeatability.gainToleranceDb > tight.repeatability.gainToleranceDb)
})

test('contrast: extra low hit points to its band and time', () => {
  const { listen } = check(repeats, render(5, { hit: true, jitter: -12 }), 'signal-change')
  assert.match(listen.feature, /band near \d\d Hz/)
  assert.ok(listen.deltaDb > 0 && listen.outsideRepeatsDb > listen.toleranceDb)
  assert.ok(listen.fromMs <= 1270 && listen.toMs >= 1270)
})

test('contrast: a different mid line at similar power is a spectral change', () => {
  const { spectrum, gainDb } = check(repeats, render(6, { line: 635 }), 'signal-change')
  assert.ok(Math.abs(gainDb) < 0.1)
  assert.match(spectrum.feature, /band near [4567]\d\d Hz/)
  assert.ok(spectrum.outsideRepeatsDb > spectrum.toleranceDb)
})

test('contrast: a late dynamic change is not normalized away', () => {
  const { listen } = check(repeats, render(7, { dip: true }), 'signal-change')
  assert.equal(listen.feature, 'broadband envelope')
  assert.ok(listen.fromMs >= 1350 && listen.toMs <= 2000 && listen.deltaDb < -5)
})

test('contrast: wildly inconsistent baseline is inconclusive, not a verdict on the candidate', () => {
  for (const outlier of [render(8, { gain: 0.25 }), render(9, { line: 1300 }), render(10, { hit: true })]) {
    check([repeats[0], outlier, repeats[1]], render(11), 'inconclusive')
  }
})

test('contrast: reject malformed, silent, mismatched, reused or missing takes', () => {
  const [a, b, c] = repeats, other = render(9)
  for (const bad of [null, [a, b], [...repeats, other]]) assert.throws(() => contrast(bad, other), /exactly three/)
  assert.throws(() => contrast([a, b, b], other), /reused/)
  assert.throws(() => contrast(repeats, c), /reused/)
  assert.throws(() => contrast(repeats, a.subarray()), /reused/)
  for (const bad of [a.subarray(0, -1), render(3, { gain: NaN }), 'not audio']) {
    assert.throws(() => contrast(repeats, bad), /WAV/)
  }
  const silent = render(3, { gain: 0 })
  assert.throws(() => contrast(repeats, silent), /signal/)
  assert.throws(() => contrast([a, silent, c], other), /signal/)
  for (const options of [{ channels: 1 }, { frames: 47999 }, { rate: 16000 }]) {
    assert.throws(() => contrast(repeats, render(4, options)), /match/)
  }
})
