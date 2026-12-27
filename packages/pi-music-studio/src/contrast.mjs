import { pcm } from '../../pi-ears/src/audio.mjs'

const limitsDb = { gain: 3, band: 7, window: 10 }
const db = power => 10 * Math.log10(power)
const round = x => Math.round(x * 100) / 100 + 0
const median = ([a, b, c]) => a + b + c - Math.min(a, b, c) - Math.max(a, b, c)

// Radix-2 Hann-windowed power spectrum. Pool power across channels, never
// waveforms. Split bins between nearby quarter-octave centres to soften edges.
function analyzer(rate) {
  const size = 2 ** Math.round(Math.log2(rate * 0.096)), hop = size / 4
  const real = new Float64Array(size), imag = new Float64Array(size)
  const reverse = new Uint32Array(size), cos = new Float64Array(size), sin = new Float64Array(size)
  const bands = new Float64Array(size / 2 + 1)
  for (let i = 0; i < size; i++) {
    reverse[i] = (reverse[i >> 1] >> 1) | ((i & 1) * size / 2)
    cos[i] = Math.cos(2 * Math.PI * i / size)
    sin[i] = Math.sin(2 * Math.PI * i / size)
    if (i <= size / 2) bands[i] = 1 + Math.max(0, 4 * Math.log2(i * rate / size / 62.5))
  }
  const width = Math.floor(bands.at(-1)) + 2
  function accumulate(samples, start, powers) {
    for (let i = 0; i < size; i++) real[reverse[i]] = (samples[start + i] ?? 0) * (1 - cos[i]) / 2
    imag.fill(0)
    for (let half = 1; half < size; half *= 2) {
      for (let base = 0; base < size; base += 2 * half) {
        for (let i = base, k = 0; i < base + half; i++, k += size / (2 * half)) {
          const j = i + half
          const x = real[j] * cos[k] + imag[j] * sin[k]
          const y = imag[j] * cos[k] - real[j] * sin[k]
          real[j] = real[i] - x; imag[j] = imag[i] - y
          real[i] += x; imag[i] += y
        }
      }
    }
    for (let i = 0; i < bands.length; i++) {
      const p = (real[i] ** 2 + imag[i] ** 2) * (i && i < size / 2 ? 2 : 1)
      const band = Math.floor(bands[i]), fraction = bands[i] - band
      powers[0] += p // Broadband envelope
      powers[band] += p * (1 - fraction)
      powers[band + 1] += p * fraction
    }
  }
  return { size, hop, width, accumulate }
}

function profile({ data, format, channels, rate, seconds }, { size, hop, width, accumulate }) {
  const read = {
    s16le: i => data.readInt16LE(2 * i) / 32768,
    s24le: i => data.readIntLE(3 * i, 3) / 8388608,
    s32le: i => data.readInt32LE(4 * i) / 2147483648,
    f32le: i => data.readFloatLE(4 * i),
  }[format]
  const frames = Math.round(rate * seconds), samples = new Float64Array(frames)
  const powers = Array.from({ length: Math.ceil(frames / hop) }, () => new Float64Array(width))
  let sum = 0
  for (let c = 0; c < channels; c++) {
    for (let i = 0; i < frames; i++) {
      samples[i] = read(i * channels + c)
      sum += samples[i] ** 2
    }
    for (let t = 0; t < powers.length; t++) accumulate(samples, t * hop - size / 2, powers[t])
  }
  const power = sum / (frames * channels)
  if (power <= 1e-9) throw new Error('No measurable signal (RMS must exceed -90 dBFS)')

  // One RMS reference for the entire take, including all quiet passages.
  // Hann mean square = 3/8. A soft floor 20 dB below take RMS prevents
  // tiny amounts of leakage in otherwise empty bands dominating the result.
  const scale = 1 / (power * channels * size ** 2 * 3 / 8)
  // Symmetric 80 ms decay keeps hits moving across a window boundary
  // (even in opposite directions) from abruptly entering/leaving the sum.
  const decay = Math.exp(-hop / (0.08 * rate))
  function levels(center) {
    const result = new Float64Array(width)
    const radius = Math.ceil(0.4 * rate / hop)
    const start = center == null ? 0 : Math.max(0, center - radius)
    const end = center == null ? powers.length : Math.min(powers.length, center + radius + 1)
    let weights = 0
    for (let t = start; t < end; t++) {
      const weight = center == null ? 1 : decay ** Math.abs(t - center)
      for (let b = 0; b < width; b++) result[b] += weight * powers[t][b]
      weights += weight
    }
    return result.map(p => db(0.01 + p * scale / weights))
  }
  return { rms: db(power), spectrum: levels(), windows: powers.map((_, t) => levels(t)) }
}

// Compare intervals, not samples: each take may move by 20 ms either way.
// A positive separation requires the candidate to clear *all* repeats.
function deviation(ranges, floor) {
  const [a, b, c, candidate] = ranges
  const refs = [a, b, c]
  const lows = refs.map(x => x.low), highs = refs.map(x => x.high)
  const spread = Math.max(0, Math.max(...lows) - Math.min(...highs))
  const outside = Math.max(0, candidate.low - Math.max(...highs), Math.min(...lows) - candidate.high)
  const tolerance = Math.max(floor, spread / 2)
  const reference = median(refs.map(x => x.value))
  return { reference, delta: candidate.value - reference, spread, outside, tolerance, score: outside - tolerance }
}

function describe({ band, delta, spread, outside, tolerance }) {
  return {
    feature: band ? `band near ${Math.round(62.5 * 2 ** ((band - 1) / 4))} Hz` : 'broadband envelope',
    deltaDb: round(delta), repeatRangeDb: round(spread), outsideRepeatsDb: round(outside), toleranceDb: round(tolerance),
  }
}

// Heuristics for matched excerpts, not confidence intervals or judgments of
// audibility. The caller establishes that these are independent performances
// of the same bars; separate recordings may legitimately be byte-identical.
export function contrast(baseline, candidate) {
  if (!Array.isArray(baseline) || baseline.length !== 3) throw new Error('Expected exactly three baseline WAVs')
  const inputs = [...baseline, candidate].map(pcm)
  const { rate, channels, seconds } = inputs[0]
  for (const [i, input] of inputs.entries()) {
    if (input.rate !== rate || input.channels !== channels || input.seconds !== seconds) {
      throw new Error('Takes must match sample rate, channels and frame count')
    }
    if (inputs.slice(0, i).some(({ data }) => data.buffer === input.data.buffer && data.byteOffset === input.data.byteOffset)) {
      throw new Error('Expected independent WAVs, not reused buffers')
    }
  }
  const fft = analyzer(rate)
  const takes = inputs.map(input => profile(input, fft))
  const rms = takes.slice(0, 3).map(t => t.rms)
  const gainDb = takes[3].rms - median(rms)
  const gainRange = Math.max(...rms) - Math.min(...rms)
  const gainTolerance = Math.max(0.5, gainRange * 1.5)
  const stepMs = 1000 * fft.hop / rate, jitter = Math.ceil(20 / stepMs)
  const count = takes[0].windows.length
  let spectrum, local, loudest, mostVariable, bandRange = 0
  for (let band = 0; band < fft.width; band++) {
    if (band) {
      const diff = deviation(takes.map(({ spectrum }) => {
        const value = spectrum[band]
        return { value, low: value, high: value }
      }), 1.5)
      bandRange = Math.max(bandRange, diff.spread)
      if (!spectrum || diff.score > spectrum.score || (diff.score === spectrum.score && diff.reference > spectrum.reference)) {
        spectrum = { ...diff, band }
      }
    }
    for (let t = 0; t < count; t++) {
      const diff = deviation(takes.map(({ windows }) => {
        const value = windows[t][band]
        let low = value, high = value
        for (let i = Math.max(0, t - jitter); i <= Math.min(count - 1, t + jitter); i++) {
          low = Math.min(low, windows[i][band]); high = Math.max(high, windows[i][band])
        }
        return { value, low, high }
      }), band ? 3.5 : 2)
      if (!mostVariable || diff.spread > mostVariable.spread) mostVariable = { ...diff, band, t }
      if (!band && (!loudest || diff.reference > loudest.reference)) loudest = { ...diff, band, t }
      if (!local || diff.score > local.score) local = { ...diff, band, t }
    }
  }
  const stable = gainRange <= limitsDb.gain && bandRange <= limitsDb.band && mostVariable.spread <= limitsDb.window
  const change = !stable ? 'inconclusive' : spectrum.score > 0 || local.score > 0 ? 'signal-change'
    : Math.abs(gainDb) > gainTolerance ? 'gain-only' : 'within-repeatability'
  // With no local outlier, cue an active passage rather than e.g. leading silence.
  const cue = mostVariable.spread > limitsDb.window ? mostVariable : stable && local.score > 0 ? local : loudest
  return {
    change, gainDb: round(gainDb), rmsDbfs: { baseline: rms.map(round), candidate: round(takes[3].rms) },
    repeatability: { stable, gainRangeDb: round(gainRange), gainToleranceDb: round(gainTolerance),
      maxBandRangeDb: round(bandRange), maxWindowRangeDb: round(mostVariable.spread),
      limitsDb: { ...limitsDb } },
    spectrum: describe(spectrum),
    listen: { fromMs: Math.max(0, Math.round((cue.t - 6) * stepMs)),
      toMs: Math.min(Math.ceil(seconds * 1000), Math.round((cue.t + 6) * stepMs)), ...describe(cue) },
    reference: 'gainDb is the RMS shift vs median repeat. Spectrum and windows use whole-take RMS with a -20 dB soft floor. Compare outsideRepeatsDb with toleranceDb.',
  }
}
