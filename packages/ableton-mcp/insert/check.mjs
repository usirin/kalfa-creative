// Synthetic only. Load the test component into an isolated executable, never a DAW.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { capture } from '../src/taps.mjs'

const host = fileURLToPath(new URL('../dist/kalfa-tap-host', import.meta.url))
const child = spawn(host, ['6'], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 8500 })
try {
  const ready = new Promise((resolve, reject) => {
    let line = ''
    child.stdout.on('data', data => {
      line += data
      if (line.includes('\n')) resolve(line)
    })
    child.once('error', reject)
    child.once('exit', () => reject(new Error('Test host stopped before readiness')))
  })
  const id = /Tap ID (\d{6})/.exec(await ready)?.[1]
  assert(id)
  const [t] = await capture([id], { startBeat: 2.125, beats: 4 }, AbortSignal.timeout(7500))
  assert.equal(t.pid, child.pid)
  assert.equal(t.frames, 96000)
  assert.equal(t.sample, 51000)
  // Test exact left/right samples against the oscillator, not the insert's own summary.
  for (let i = 0; i < t.frames; ++i) {
    const phase = (51000 + i) * (2 * Math.PI / 48000)
    assert(Math.abs(t.wav.readFloatLE(44 + i * 8) - .25 * Math.sin(220 * phase)) < 1e-7)
    assert(Math.abs(t.wav.readFloatLE(48 + i * 8) - .25 * Math.sin(330 * phase)) < 1e-7)
  }
  t.wav.fill(0)
  console.log('Synthetic AU → local socket → cropped WAV: 96,000 stereo frames verified.')
  await once(child, 'exit')
} finally { child.kill() }
