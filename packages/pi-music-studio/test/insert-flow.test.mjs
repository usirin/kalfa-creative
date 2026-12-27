import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const host = fileURLToPath(new URL('../../ableton-mcp/dist/kalfa-tap-host', import.meta.url))
const enabled = process.env.KALFA_TEST_INSERT === '1'

test('Pi RPC arms only the synthetic insert, measures locally and clears the take without a model turn',
  { skip: !enabled && 'Opt in with npm run check:studio', timeout: 16000 }, async () => {
    assert(existsSync(host), 'Build the test component first')
    const pi = spawn('pi', ['-ne', '-nc', '-ns', '-np', '-nt', '--no-session', '--no-mcp', '-e', root, '--mode', 'rpc'],
      { timeout: 14500, stdio: ['pipe', 'pipe', 'inherit'] })
    const send = obj => pi.stdin.write(JSON.stringify(obj) + '\n')
    let fixture, id, measured = false, cleared = false
    try {
      const lines = createInterface({ input: pi.stdout })
      send({ type: 'get_commands' })
      for await (const line of lines) {
        const event = JSON.parse(line)
        assert.notEqual(event.type, 'agent_start', 'local capture must never start a model turn')
        if (event.type === 'response') assert.equal(event.success, true, event.error)
        if (event.command === 'get_commands') {
          assert(event.data.commands.find(c => c.name === 'take'))
          fixture = spawn(host, ['9'], { timeout: 11000, stdio: ['ignore', 'pipe', 'inherit'] })
          const fixtureLines = createInterface({ input: fixture.stdout })
          const banner = (await fixtureLines[Symbol.asyncIterator]().next()).value
          id = /Tap ID (\d{6})/.exec(banner)?.[1]
          assert(id)
          send({ type: 'prompt', message: `/take 2 1 ${id}` })
        }
        if (event.method === 'confirm') {
          assert.equal(event.title, 'Arm a local take?')
          assert(event.message.includes(`taps ${id}\n`))
          send({ type: 'extension_ui_response', id: event.id, confirmed: true })
        }
        if (event.method === 'notify') {
          if (!measured) {
            assert(event.message.includes(`#1 · Tap ${id} · 96000 frames at 48000 Hz`), event.message)
            assert(event.message.includes('LUFS'))
            measured = true
          } else if (event.message === 'Local takes cleared.') { cleared = true; break }
        }
        if (event.command === 'prompt' && measured) send({ type: 'prompt', message: '/takes clear' })
      }
      assert(measured && cleared)
    } finally { fixture?.kill(); pi.stdin.end(); pi.kill() }
  })
