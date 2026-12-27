import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planPass, playPass, runPasses } from '../src/pass.mjs'
import { checkClock, align } from '../src/process-audio.mjs'
import { Inspections, changeReport } from '../src/inspection.mjs'

const initial = { is_playing: false, record_mode: false, session_record: false, back_to_arranger: false,
  punch_in: false, punch_out: false, arrangement_overdub: false, metronome: false, tempo: 120,
  signature_numerator: 4, signature_denominator: 4, loop: true, loop_start: 0, loop_length: 64,
  start_time: 1, current_song_time: 11.32, master_track: 'one', last_event_time: 64 }
const plan = planPass(initial, 3, 2)
const signal = new AbortController().signal
const origin = 13000443355667788n
function recording() {
  const rate = 8000, frames = plan.seconds * rate, wav = Buffer.alloc(44 + frames * 4)
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 4, 28)
  wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(frames * 4, 40)
  for (let i = 0; i < frames; i++) wav.writeUInt32LE(i, 44 + 4 * i)
  return { seconds: plan.seconds, wav, metadata: { pid: 41, frames, rate, firstNs: String(origin),
    endNs: String(origin + BigInt(plan.seconds) * 1000000000n), maxDriftNs: 500 } }
}

test('align uses the actual host start and observed beats, not subprocess launch time', () => {
  const rec = recording()
  const reads = Array.from({ length: 56 }, (_, i) => {
    const before = origin + BigInt(140 + 100 * i) * 1000000n
    return { before, after: before + 10000000n, beat: plan.cue + i / 5 }
  })
  const take = align(rec, reads, plan)
  assert.equal(take.frames, 32000); assert.equal(take.wav.readUInt32LE(44), 9160)
  assert.equal(take.wav.readUInt32LE(take.wav.length - 4), 41159)
  assert.throws(() => align(rec, reads.slice(0, 40), plan), /Incomplete/)
  reads[17].beat += 2
  assert.throws(() => align(rec, reads, plan), /Seek/)
  for (const invalid of [{ rate: 1 }, { frames: 0 }, { firstNs: 'wrong' }, { maxDriftNs: 4500000 }, { pid: 0 }]) {
    assert.throws(() => checkClock({ ...rec, metadata: { ...rec.metadata, ...invalid } }))
  }
  rec.wav.writeUInt32LE(10, 40)
  assert.throws(() => checkClock(rec), /stereo/)
})

test('no record modes, running playback, wrap, meter changes or excessive durations', () => {
  for (const field of ['is_playing', 'session_record', 'record_mode', 'metronome', 'back_to_arranger']) {
    assert.throws(() => planPass({ ...initial, [field]: true }, 3, 2))
  }
  assert.throws(() => planPass({ ...initial, signature_numerator: 3 }, 3, 2))
  for (const bar of [1, 16]) assert.throws(() => planPass(initial, bar, 2))
  assert.throws(() => planPass(initial, 2, 8))
})

function host(interrupt) {
  const state = { ...initial }, calls = [], rec = recording()
  let ms = 0, begin, settle
  const song = {
    get: async () => 'Untitled',
    set: async (k, value) => { calls.push(k); state[k] = value },
    safeStartPlaying: async () => { calls.push('start'); begin = ms; state.is_playing = true; return true },
    safeStopPlaying: async () => { calls.push('stop'); state.is_playing = false; return true },
  }
  const deps = {
    now: () => origin + BigInt(ms - 70) * 1000000n,
    read: async () => ({ ...state }),
    wait: async dt => {
      ms += dt
      if (!state.is_playing) return
      state.current_song_time = plan.cue + (ms - begin) / 500
      if (ms > 900) interrupt?.(state)
      if (ms - begin >= rec.seconds * 1000) settle.resolve(rec)
    },
    open: (_, stop) => {
      settle = Promise.withResolvers()
      stop.addEventListener('abort', () => settle.reject(new Error('stopped')))
      return { ready: Promise.resolve(), done: settle.promise }
    },
  }
  return { state, calls, song, deps, rec }
}

test('own playback alone is stopped; restore two independent cursor positions and clear uncropped audio', async () => {
  const h = host()
  const t = await playPass(h.song, initial, plan, signal, h.deps)
  assert.equal(t.frames, 32000); assert.deepEqual(h.state, initial); assert(h.rec.wav.every(x => x === 0))
  assert.deepEqual(h.calls, ['current_song_time', 'start_time', 'start', 'stop', 'current_song_time', 'start_time'])
})

test('stop, seek, recording, set switch or lost start race never cause a restart or rewind', async () => {
  for (const change of [{ is_playing: false }, { current_song_time: 21 }, { record_mode: true }, { master_track: 'new' }]) {
    const h = host(state => Object.assign(state, change))
    await assert.rejects(playPass(h.song, initial, plan, signal, h.deps))
    assert.deepEqual(h.calls, ['current_song_time', 'start_time', 'start'])
  }
  const h = host()
  h.song.safeStartPlaying = async () => false
  await assert.rejects(playPass(h.song, initial, plan, signal, h.deps), /ownership/)
  assert.deepEqual(h.calls, ['current_song_time', 'start_time'])
})

test('capture failure before or during playback restores the cursor and never retries', async () => {
  for (const when of ['before', 'during']) {
    const h = host()
    if (when === 'before') h.deps.open = () => { throw new Error('unavailable') }
    else {
      const normal = h.deps.wait
      h.deps.wait = async ms => {
        if (h.state.is_playing) throw new Error('unavailable')
        await normal(ms)
      }
    }
    await assert.rejects(playPass(h.song, initial, plan, signal, h.deps), /unavailable/)
    assert.deepEqual(h.state, initial)
    assert.equal(h.calls.filter(c => c === 'start').length, when === 'before' ? 0 : 1)
  }
})

const mix = () => ({ window: { startBeat: 8, beats: 8 }, main: { id: 'one', name: 'Main' }, returns: {}, tracks: {
  bass: { name: 'Bass', mixer: { volume: { value: .45 }, sends: [{ value: .23 }] }, routing: { output: 'Main' }, devices: {}, clips: {} },
} })
test('one permission for exactly three repeats; a changed send invalidates the whole group', async () => {
  const h = host(), options = { bar: 3, count: 2, repeats: 3 }
  let count = 0, permit = false, dirty = false
  const takes = []
  const run = () => runPasses(h.song, options, signal, { confirm: async p => { count++; assert.equal(p.repeats, 3); return permit }, status() {} }, {
    read: h.deps.read, play: async () => { const wav = Buffer.from('audio'); takes.push(wav); return { wav, pid: 1, rate: 48000 } },
    inspect: async () => { const m = mix(); if (dirty && takes.length === 5) m.tracks.bass.mixer.sends[0].value = .2; return m },
  })
  assert.deepEqual(await run(), []); assert.equal(takes.length, 0)
  permit = true; assert.equal((await run()).length, 3); assert.equal(count, 2)
  dirty = true; await assert.rejects(run(), /sends/); assert.equal(takes.length, 5)
  assert(takes.slice(3).every(w => w.every(x => x === 0))); assert.equal(takes[0].toString(), 'audio')
})

test('Code Mode checks every change, even beyond page one; rejects missing edits, stale handles and wrong Set', async () => {
  const a = mix(), b = mix(), allowed = ['tracks.bass.mixer.volume.value']
  const desk = new Inspections(async () => mix())
  const { id } = await desk.inspect({})
  assert.equal(desk.find({ id, contains: 'BASS' }).rows[0].path, 'tracks.bass')
  assert.throws(() => desk.diff({ before: id, after: id }))
  assert.deepEqual(changeReport(a, b, allowed).missing, allowed)
  b.tracks.bass.mixer.volume.value = .33
  assert.equal(changeReport(a, b, allowed).matches, true)
  b.tracks.bass.mixer.sends[0].value = .8
  assert.equal(changeReport(a, b, allowed).unexpected, 1)
  for (let n = 0; n < 20; n++) b.tracks.bass.devices[n] = { data: 'private' }
  const report = changeReport(a, b, allowed)
  assert.equal(report.unexpected, 21); assert.equal(report.next, 12); assert(!JSON.stringify(report).includes('private'))
  b.main.id = 'other'; assert.throws(() => changeReport(a, b), /Set/)
  for (let i = 0; i < 8; i++) await desk.inspect({})
  assert.throws(() => desk.get(id), /expired/)
})
