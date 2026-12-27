import assert from 'node:assert/strict'
import test from 'node:test'
import { differences, snapshot } from '../src/snapshot.mjs'

const window = { startBeat: 4, beats: 8 }

// Synthetic wrappers match ableton-js: uncached collection gets supply fresh
// .raw metadata, while other fields require an explicit get(key, false).
function fixture() {
  const calls = []
  let active = 0, peak = 0, nextId = 0
  function object(raw, properties) {
    return {
      raw, properties,
      async get(key, cache) {
        assert.equal(cache, false)
        assert.ok(Object.hasOwn(properties, key), `unexpected read: ${key}`)
        calls.push(key)
        peak = Math.max(peak, ++active)
        await Promise.resolve()
        active--
        return properties[key]
      },
    }
  }
  function parameter(name, value) {
    return object({ get id() { return ++nextId }, name, value }, { automation_state: 0 })
  }
  function track(id, kind = 'track') {
    const mixer = object({}, {
      volume: parameter('Volume', 0.8), panning_mode: 0, panning: parameter('Pan', 0),
      track_activator: parameter('Track Activator', 1), sends: [parameter('A', 0)],
    })
    return object({ id, name: id, is_foldable: kind === 'group', is_grouped: false, mute: false, solo: 0 }, {
      current_output_routing: 'Main', current_output_sub_routing: '1/2', mixer_device: mixer, devices: [],
      ...(kind === 'track' && { can_be_armed: true, arm: false, has_audio_output: true, current_input_routing: 'All Ins',
        current_input_sub_routing: 'All Channels', current_monitoring_state: 1, arrangement_clips: [] }),
    })
  }
  const lead = track('lead'), group = track('bus', 'group'), main = track('master', 'main'), send = track('fx', 'return')
  const mixer = lead.properties.mixer_device.properties
  const synth = object({ id: 'synth', class_name: 'Operator', name: 'Keys' }, {
    is_active: true, parameters: [parameter('Device On', 1), ...Array.from({ length: 12 }, () => parameter('Level', 0.2))],
  })
  lead.properties.devices.push(synth)
  const note = { note_id: 42, start_time: 0, pitch: 61, velocity: 80, duration: 1, mute: false,
    probability: 1, velocity_deviation: 0, release_velocity: 64 }
  const notes = [note, { ...note, pitch: 64 }]
  const clip = object({ id: 'c', name: 'Idea', start_time: 2, end_time: 6, muted: false, is_midi_clip: true, is_audio_clip: false },
    { looping: true, loop_start: -1, loop_end: 3, start_marker: 0, end_marker: 4 })
  clip.getNotesExtended = async (...args) => {
    assert.deepEqual(args, [-1, 0, 5, 128])
    return notes
  }
  lead.properties.arrangement_clips.push(clip)
  const song = object({}, { tracks: [lead, group], return_tracks: [send], master_track: main })
  return { song, lead, group, main, send, mixer, synth, clip, notes, note, calls, parameter, peak: () => peak,
    read: signal => snapshot(song, window, signal) }
}

const paths = (a, b) => differences(a, b).map(change => change.path)

test('a fader contributes one independent change; sends, returns and main are covered', async () => {
  const f = fixture()
  const before = await f.read()
  f.mixer.volume.raw.value = 0.5
  assert.deepEqual(differences(before, await f.read()), [
    { path: 'tracks.lead.mixer.volume.value', before: 0.8, after: 0.5 },
  ])
  f.mixer.sends[0].raw.value = 0.1
  assert.deepEqual(paths(before, await f.read()), ['tracks.lead.mixer.sends.0.value', 'tracks.lead.mixer.volume.value'])
  f.send.raw.solo = true
  f.main.properties.mixer_device.properties.panning.raw.value = -0.1
  assert.deepEqual(paths(before, await f.read()).slice(0, 2), ['main.mixer.pan.value', 'returns.fx.solo'])
  assert.equal(f.peak(), 6)
})

test('uncached reads ignore transport, wrapper IDs, note IDs/order and floating noise; result survives JSON', async () => {
  const f = fixture()
  const before = await f.read()
  assert.deepEqual(before, JSON.parse(JSON.stringify(before)))
  f.song.properties.current_song_time = 100
  f.song.properties.is_playing = true
  f.note.note_id++
  f.notes.reverse()
  f.mixer.volume.raw.value += 1e-8
  assert.deepEqual(differences(before, await f.read()), [])
  assert.equal(f.calls.includes('current_song_time') || f.calls.includes('is_playing'), false)
  assert.ok(before.limitations.some(text => text.includes('automation curves')))
})

test('automated parameters, mute and device activation exclude position-dependent values, not automation states', async () => {
  const f = fixture()
  const params = [f.mixer.volume, f.mixer.track_activator, ...f.synth.properties.parameters]
  for (const p of params) p.properties.automation_state = 1
  const before = await f.read()
  for (const p of params) p.raw.value = 0.32
  f.lead.raw.mute = true
  f.synth.properties.is_active = false
  assert.deepEqual(paths(before, await f.read()), [])
  f.mixer.volume.properties.automation_state = 2
  assert.deepEqual(paths(before, await f.read()), ['tracks.lead.mixer.volume.automationState'])
})

test('master ID detects set replacement, track IDs detect same-name replacements and order changes', async () => {
  const f = fixture()
  const before = await f.read()
  f.main.raw.id = 'different'
  assert.deepEqual(paths(before, await f.read()), ['main.id'])
  f.main.raw.id = 'master'
  f.lead.raw.id = 'new.id'
  assert.deepEqual(paths(before, await f.read()), ['tracks.lead', 'tracks.new%2Eid'])
  f.lead.raw.id = 'lead'
  f.song.properties.tracks.reverse()
  assert.deepEqual(paths(before, await f.read()), ['tracks.bus.order', 'tracks.lead.order'])
})

test('routing, grouping, arm and parameter slots are distinct; only ordinary tracks get Arrangement reads', async () => {
  const f = fixture()
  const before = await f.read()
  f.lead.raw.is_grouped = true
  f.lead.properties.group_track = f.group.raw
  f.lead.properties.current_output_routing = 'Group'
  f.lead.properties.arm = true
  f.synth.properties.parameters[3].raw.value = 0.99
  f.synth.properties.is_active = false
  assert.deepEqual(paths(before, await f.read()), [
    'tracks.lead.arm', 'tracks.lead.devices.synth.active', 'tracks.lead.devices.synth.parameters.3.value',
    'tracks.lead.groupId', 'tracks.lead.routing.output',
  ])
  assert.equal(f.calls.filter(key => key === 'arrangement_clips').length, 2)
})

test('only overlapping clips; muted notes affect the digest and audio clips do not read notes or paths', async () => {
  const f = fixture()
  const before = await f.read()
  f.lead.properties.arrangement_clips.push({ raw: { start_time: 0, end_time: 4 } }, { raw: { start_time: 12, end_time: 15 } })
  f.note.mute = true
  assert.deepEqual(paths(before, await f.read()), ['tracks.lead.clips.c.noteDigest'])
  f.clip.raw.is_audio_clip = true
  f.clip.raw.is_midi_clip = false
  f.clip.getNotesExtended = assert.fail
  f.clip.raw.name = '/private/audio/recording.wav'
  f.clip.properties.file_path = f.clip.raw.name
  const audio = await f.read()
  assert.ok(!JSON.stringify(audio).includes('/private/'))
  assert.ok(!f.calls.includes('file_path'))
  f.clip.raw.muted = true
  f.clip.properties.loop_end++
  assert.deepEqual(paths(audio, await f.read()), ['tracks.lead.clips.c.loopEnd', 'tracks.lead.clips.c.muted'])
})

test('tracks with only MIDI output may lack audio sends', async () => {
  const f = fixture()
  f.lead.properties.has_audio_output = false
  f.mixer.sends = []
  assert.deepEqual((await f.read()).tracks.lead.mixer.sends, [])
})

test('missing, ambiguous and invalid evidence cannot silently compare equal', async () => {
  for (const corrupt of [
    f => { f.main.raw.id = null }, f => { f.lead.raw.id = f.group.raw.id }, f => { f.mixer.sends = [] },
    f => { f.note.mute = undefined }, f => { f.clip.getNotesExtended = async () => null },
    f => { f.mixer.volume.raw.value = NaN }, f => { f.synth.properties.parameters[0].properties.automation_state = 5 },
    f => { f.lead.raw.is_grouped = true; f.lead.properties.group_track = null },
    f => { f.lead.properties.arrangement_clips = undefined },
  ]) {
    const f = fixture()
    corrupt(f)
    await assert.rejects(f.read(), /snapshot evidence/)
  }
})

test('abort before starting or during an unresponsive read stops further scheduling', async () => {
  const f = fixture()
  await assert.rejects(f.read(AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(f.calls, [])
  const controller = new AbortController()
  f.song.get = () => new Promise(() => {})
  const pending = f.read(controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})

test('bounds an unresponsive RPC and rejects invalid windows and oversized collections', async t => {
  const f = fixture()
  await assert.rejects(snapshot(f.song, { startBeat: 1, beats: 0 }), /window/)
  assert.deepEqual(f.calls, [])
  f.song.properties.tracks = Array(20_000).fill(f.lead)
  await assert.rejects(f.read(), /snapshot evidence: tracks/)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.song.get = () => new Promise(() => {})
  const pending = f.read()
  t.mock.timers.tick(10_000)
  await assert.rejects(pending, /timed out: tracks/)
})

test('split stereo pan compares both controls independently', async () => {
  const f = fixture()
  f.mixer.panning_mode = 1
  f.mixer.left_split_stereo = f.parameter('Left', -1)
  f.mixer.right_split_stereo = f.parameter('Right', 1)
  delete f.mixer.panning
  const before = await f.read()
  f.mixer.left_split_stereo.raw.value = -0.75
  f.mixer.right_split_stereo.raw.value = 0.5
  assert.deepEqual(paths(before, await f.read()), ['tracks.lead.mixer.left.value', 'tracks.lead.mixer.right.value'])
})
