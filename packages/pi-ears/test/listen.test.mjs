import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { makeProbe } from '../src/probe.mjs'
import { attach } from '../src/attach.mjs'
import { listener } from '../src/session.mjs'
import { pcm, prepare } from '../src/audio.mjs'
import ears from '../index.js'
import studio from '../../pi-music-studio/index.js'

const model = { provider: 'openai-codex', id: 'gpt-6.3-astra', baseUrl: 'https://chatgpt.com/backend-api' }
const payload = text => ({ model: model.id, input: [{ role: 'user', content: [{ type: 'input_text', text }] }] })
const hasAudio = obj => JSON.stringify(obj ?? {}).includes('input_audio')
const ff = { skip: spawnSync('ffmpeg', ['-version']).status !== 0 && 'FFmpeg required' }

function harness() {
  const commands = {}, events = {}, messages = []
  const pi = {
    on(name, fn) { events[name] = fn },
    registerCommand(name, command) { commands[name] = command },
    sendUserMessage(text) { messages.push(text) },
  }
  const ctx = { isIdle: () => true, model, hasUI: true, ui: { notify() {}, confirm: async () => false },
    sessionManager: { getSessionId: () => 'session' } }
  return { commands, events, messages, pi, ctx }
}

test('only the intended model, route and last user message can receive audio', () => {
  const p = payload('check')
  const clips = [makeProbe(4).wav]
  for (const other of [{ id: 'different' }, { provider: 'other' }, { baseUrl: 'https://example.org' }]) {
    assert.equal(attach(p, { ...model, ...other }, 'check', clips), undefined)
  }
  assert.equal(attach(p, model, 'unrelated', clips), undefined)
  assert.equal(attach({ ...p, input: p.input.concat(payload('later').input) }, model, 'check', clips), undefined)
  const next = attach(p, model, 'check', clips)
  assert.equal(hasAudio(next), true)
  assert.deepEqual(p, payload('check'))
})

test('declining any real-audio command opens nothing and queues nothing', async () => {
  const { pi, ctx, commands, messages } = harness()
  ears(pi); studio(pi)
  await commands.listen.handler('missing.wav', ctx)
  await commands.compare.handler('missing.wav | missing.wav', ctx)
  await commands.jam.handler('2', ctx)
  assert.deepEqual(messages, [])
})

test('audio is single use and never in the stored prompt; no replay after a switch or mismatch', ff, async () => {
  const { pi, ctx, events, messages } = harness()
  const listen = listener(pi)
  const ask = () => listen(ctx, async () => [makeProbe().wav], 'Count')
  const send = text => events.before_provider_request({ payload: payload(text) }, ctx)
  await ask()
  assert(!hasAudio(messages))
  assert(hasAudio(send(messages[0])))
  assert(!hasAudio(send(messages[0])))
  await ask()
  assert(!hasAudio(send('unrelated prompt')))
  assert(!hasAudio(send(messages[1])))
  await ask()
  events.model_select()
  assert(!hasAudio(send(messages[2])))
  await ask()
  events.session_shutdown()
  assert(!hasAudio(send(messages[3])))
})

test('the next session cannot inherit a clip still being acquired', async () => {
  const { pi, ctx, events, messages } = harness()
  const listen = listener(pi)
  const result = listen(ctx, signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  }), 'listen')
  await assert.rejects(listen(ctx, async () => [], 'second'), /Wait/)
  events.session_shutdown()
  await assert.rejects(result, { name: 'AbortError' })
  assert.deepEqual(messages, [])
})

test('reject truncated and mislabeled audio, silent files, and mismatched windows', ff, async () => {
  const { wav } = makeProbe()
  assert.throws(() => pcm(wav.subarray(0, -1)))
  const broken = Buffer.from(wav)
  broken.writeUInt16LE(9, 20)
  assert.throws(() => pcm(broken))
  const shorter = Buffer.from(wav.subarray(0, -4800))
  shorter.writeUInt32LE(shorter.length - 8, 4)
  shorter.writeUInt32LE(shorter.length - 44, 40)
  await assert.rejects(prepare([wav, shorter]), /equal duration/)
  await assert.rejects(prepare([wav.fill(0, 44)]), /signal/)
})

test('a louder copy loses its 6 dB advantage after actual MP3 encoding', ff, async () => {
  const { wav } = makeProbe(5)
  const loud = Buffer.from(wav)
  for (let i = 44; i < loud.length; i += 2) loud.writeInt16LE(2 * loud.readInt16LE(i), i)
  const { readings, clips } = await prepare([wav, loud])
  assert(Math.abs(readings[1].lufs - readings[0].lufs - 6.02) < 0.12)
  const measured = clips.map(({ data }) => {
    const result = spawnSync('ffmpeg', ['-nostdin', '-nostats', '-f', 'mp3', '-i', 'pipe:0',
      '-af', 'ebur128=framelog=verbose', '-f', 'null', '-'], { input: data })
    assert.equal(result.status, 0)
    return Number(/Integrated loudness:\s+I:\s+([-\d.]+) LUFS/.exec(result.stderr.toString())[1])
  })
  assert(Math.abs(measured[0] - measured[1]) < 0.2)
})
