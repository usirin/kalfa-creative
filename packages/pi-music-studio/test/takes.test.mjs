import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnSync } from 'node:child_process'
import { registerTakes, Takes } from '../src/takes.mjs'
import { makeProbe } from '../../pi-ears/src/probe.mjs'
import { prepare, pcm } from '../../pi-ears/src/audio.mjs'

const take = () => ({ pid: 42, id: '123456', startBeat: 4, beats: 7, rate: 24000,
  bpm: 120, frames: 84000, wav: makeProbe(3).wav, fingerprint: 'test' })
const ff = { skip: spawnSync('ffmpeg', ['-version']).status !== 0 && 'FFmpeg required' }

test('temporary audio is cleared, expires, and cannot be selected by an old number', async () => {
  const desk = new Takes()
  const a = take(), b = take()
  desk.add([a]); desk.clear()
  assert(a.wav.every(x => x === 0))
  assert.deepEqual(desk.add([b], 5), ['2'])
  assert.throws(() => desk.pick(['1']), /expired/)
  await delay(25)
  assert.throws(() => desk.pick(['2']), /expired/)
  assert(b.wav.every(x => x === 0))
})

test('matching frame count does not excuse the wrong bar, another track or reused baseline', () => {
  const desk = new Takes()
  const keys = desk.add([take(), take(), take(), take(), { ...take(), startBeat: 8 }, { ...take(), id: '654321' }])
  assert.equal(desk.compare(keys.slice(0, 4)).change, 'within-repeatability')
  assert.throws(() => desk.pick(['1', '5']), /startBeat/)
  assert.throws(() => desk.compare(['1', '2', '3', '6']), /same tap/)
  assert.throws(() => desk.compare(['1', '1', '3', '4']), /distinct/)
  const [a, b] = desk.pick(['1', '6'], true)
  assert.equal(desk.reveal(), a === desk.get('1').wav ? 'A = #1, B = #6' : 'A = #6, B = #1')
  assert.notEqual(a, b)
  desk.clear()
})

test('recording consent is not upload consent; cancellation and session changes discard takes', ff, async () => {
  let consent = false, calls = 0, sends = 0, session = 'one'
  const commands = {}, events = {}, ctx = { hasUI: true, isIdle: () => true,
    ui: { confirm: async () => consent, notify() {}, setStatus() {} },
    sessionManager: { getSessionId: () => session } }
  const pi = { on: (key, cb) => { events[key] = cb }, registerCommand: (key, def) => { commands[key] = def.handler } }
  const t = take()
  registerTakes(pi, async () => { sends++ }, async (ids, range) => {
    assert.deepEqual(ids, ['123456']); assert.deepEqual(range, { startBeat: 4, beats: 8 })
    calls++; return [t]
  })
  await commands.take('2 2 123456', ctx); assert.equal(calls, 0)
  consent = true
  await commands.take('2 2 123456', ctx); assert.equal(calls, 1)
  consent = false
  await commands.hear('1', ctx); assert.equal(sends, 0)
  consent = true
  session = 'two'
  await assert.rejects(commands.hear('1', ctx), /expired/)
  assert.equal(sends, 0); assert(t.wav.every(x => !x))
})

test('WAV listening preserves stereo, timing and the relative level of a quiet passage', ff, async () => {
  const src = makeProbe(4).wav
  const samples = src.subarray(44)
  const stereo = Buffer.alloc(44 + samples.length * 2)
  src.copy(stereo, 0, 0, 44)
  stereo.writeUInt32LE(stereo.length - 8, 4); stereo.writeUInt16LE(2, 22)
  stereo.writeUInt32LE(96000, 28); stereo.writeUInt16LE(4, 32); stereo.writeUInt32LE(samples.length * 2, 40)
  for (let i = 0; i < samples.length; i += 2) {
    const v = samples.readInt16LE(i) >> (i < samples.length / 2 ? 1 : 0)
    stereo.writeInt16LE(v, 44 + 2 * i); stereo.writeInt16LE(-v, 46 + 2 * i)
  }
  const { clips } = await prepare([stereo], undefined, 'pcm')
  assert.equal(clips[0].mime, 'audio/wav')
  assert.deepEqual(pcm(clips[0].data).data, stereo.subarray(44))
})
