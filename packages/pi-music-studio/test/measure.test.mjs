import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measure, compareTakes } from '../src/measure.mjs'

const tone = (i, rate) => 0.5 * Math.sin(2 * Math.PI * 500 * i / rate)
function wav(sample = tone, { rate = 16000, channels = 2, frames = rate, bits = 16, float = false } = {}) {
  const stride = channels * bits / 8, bytes = frames * stride
  const out = Buffer.alloc(44 + bytes + bytes % 2)
  out.write('RIFF'); out.writeUInt32LE(out.length - 8, 4); out.write('WAVEfmt ', 8)
  out.writeUInt32LE(16, 16); out.writeUInt16LE(float ? 3 : 1, 20); out.writeUInt16LE(channels, 22)
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * stride, 28)
  out.writeUInt16LE(stride, 32); out.writeUInt16LE(bits, 34); out.write('data', 36); out.writeUInt32LE(bytes, 40)
  for (let i = 0; i < frames * channels; i++) {
    const x = sample(Math.floor(i / channels), rate, i % channels), offset = 44 + i * bits / 8
    if (float) out.writeFloatLE(x, offset)
    else out.writeIntLE(Math.round(x * 2 ** (bits - 1)), offset, bits / 8)
  }
  return out
}
const baseline = () => [wav(), wav(), wav()]
const near = (x, expected) => assert.ok(Math.abs(x - expected) < 0.01, `${x} vs ${expected}`)
function bounded(report) {
  const json = JSON.stringify(report, (_, x) => {
    if (typeof x === 'number') assert.ok(Number.isFinite(x))
    return x
  })
  assert.ok(Buffer.byteLength(json) < 4000)
  assert.deepEqual(JSON.parse(json), report)
}

test('measure: consistent PCM scales and crest for mono and stereo', () => {
  for (const format of [{ bits: 16 }, { bits: 24 }, { bits: 32 }, { bits: 32, float: true }]) {
    for (const channels of [1, 2]) {
      const m = measure(wav(tone, { ...format, channels }))
      assert.equal(m.channels, channels)
      assert.equal(m.frames, 16000)
      assert.equal(m.signal, true)
      near(m.peakDbfs, -6.02); near(m.rmsDbfs, -9.03); near(m.crestDb, 3.01)
      assert.equal(m.stereoCorrelation, channels === 1 ? null : 1)
      near(m.monoLossDb, 0)
      bounded(m)
    }
  }
})

test('measure: bass, mid and treble dominate their respective bands', () => {
  for (const [hz, key] of [[50, 'below150Hz'], [500, 'from150To2500Hz'], [5000, 'above2500Hz']]) {
    const { bandsDbfs } = measure(wav((i, rate) => 0.5 * Math.sin(2 * Math.PI * hz * i / rate)))
    for (const other of Object.keys(bandsDbfs)) if (other !== key) assert.ok(bandsDbfs[key] > bandsDbfs[other] + 10)
  }
})

test('measure: short windows, transient timing and silence remain bounded', () => {
  const m = measure(wav((i, rate) => i < rate / 2 ? 0 : tone(i, rate)))
  assert.equal(m.dynamics.p10Dbfs, -160)
  near(m.dynamics.p90Dbfs, -9.03)
  near(m.dynamics.peakAtMs, 500.5)
  const silent = measure(wav(() => 0, { frames: 1, channels: 1, bits: 24 }))
  assert.equal(silent.signal, false)
  bounded(silent)
  bounded(measure(wav(() => 3e38, { frames: 1, bits: 32, float: true })))
})

test('compareTakes: hidden duplicate and static gain vs changed signal', () => {
  const refs = baseline()
  const duplicate = compareTakes(refs, Buffer.from(refs[1]))
  assert.equal(duplicate.change, 'within-repeatability')
  assert.equal(duplicate.difference.residualRmsPct, 0)
  bounded(duplicate)
  const quieter = compareTakes(refs, wav((i, rate) => 0.5 * tone(i, rate), { bits: 24 }))
  assert.equal(quieter.change, 'gain-only')
  near(quieter.difference.gainDb, -6.02)
  bounded(quieter)
  const cancelled = compareTakes(refs, wav((i, rate, c) => (c ? -1 : 1) * tone(i, rate)))
  assert.equal(cancelled.change, 'signal-change')
  assert.equal(cancelled.candidate.stereoCorrelation, -1)
  assert.ok(cancelled.candidate.monoLossDb > 90)
  bounded(cancelled)
  assert.equal(compareTakes(refs, wav((i, rate) => tone(i - 1, rate))).change, 'signal-change')
})

test('compareTakes: peak residual catches one changed transient despite low RMS residual', () => {
  const result = compareTakes(baseline(), wav((i, rate) => i === 8000 ? 0.1 : tone(i, rate)))
  assert.ok(result.difference.residualRmsPct < result.repeatability.tolerance.residualRmsPct)
  assert.ok(result.difference.residualPeakPct > result.repeatability.tolerance.residualPeakPct)
  assert.equal(result.change, 'signal-change')
  assert.equal(result.difference.worstAtMs, 500)
})

test('compareTakes: observed scatter widens tolerance, gross differences invalidate it', () => {
  const scaled = gain => wav((i, rate) => gain * tone(i, rate))
  const refs = [...baseline(), scaled(1.03)]
  const result = compareTakes(refs, scaled(1.035))
  assert.equal(result.repeatability.takes, 4)
  assert.ok(result.repeatability.worst.gainDb > 0.2)
  assert.equal(result.change, 'within-repeatability')
  for (const bad of [scaled(0.5), scaled(-1), wav((i, rate) => i === 8000 ? 0.4 : tone(i, rate))]) {
    assert.throws(() => compareTakes([wav(), bad, wav()], wav()), /Inconsistent baseline/)
  }
})

test('compareTakes: mono render variation can mask a duplicate but not a larger change', () => {
  const mix = level => wav((i, rate) => tone(i, rate) + level * Math.sin(2 * Math.PI * 1700 * i / rate),
    { channels: 1, bits: 32, float: true })
  const refs = [mix(0), mix(0.01), mix(-0.01)]
  const repeat = compareTakes(refs, Buffer.from(refs[2]))
  near(repeat.repeatability.worst.residualRmsPct, 2)
  assert.equal(repeat.change, 'within-repeatability')
  assert.equal(compareTakes(refs, mix(0.05)).change, 'signal-change')
  bounded(repeat)
})

test('reject malformed, nonfinite, silent, reused and mismatched takes', () => {
  const refs = baseline(), silent = wav(() => 0)
  assert.throws(() => measure(refs[0].subarray(0, -1)), /WAV/)
  for (const x of [NaN, Infinity, -Infinity]) {
    const bad = wav(() => x, { bits: 32, float: true, frames: 2 })
    assert.throws(() => measure(bad), /WAV/)
    assert.throws(() => compareTakes(refs, bad), /WAV/)
  }
  assert.throws(() => compareTakes(refs.slice(1), wav()), /independent/)
  assert.throws(() => compareTakes([...refs, refs[0]], wav()), /independent/)
  assert.throws(() => compareTakes(refs, silent), /signal/)
  assert.throws(() => compareTakes([silent, ...refs], wav()), /signal/)
  assert.throws(() => compareTakes([...refs, silent], wav()), /signal/)
  for (const options of [{ rate: 22050, frames: 16000 }, { channels: 1 }, { frames: 16001 }]) {
    const mismatch = wav(tone, options)
    assert.throws(() => compareTakes(refs, mismatch), /match/)
    assert.throws(() => compareTakes([...refs, mismatch], wav()), /match/)
  }
})
