// Opt-in smoke test. Uses the operator's Codex account. No files, microphone,
// Ableton, external tools, session history or model access to the correct answer.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const child = spawn('pi', ['-ne', '-nc', '-ns', '-np', '-nt', '--no-session', '--no-mcp',
  '--model', 'openai-codex/gpt-6.3-astra:low', '-e', root, '--mode', 'rpc'],
  { stdio: ['pipe', 'pipe', 'inherit'], timeout: 60_000 })
const send = message => child.stdin.write(JSON.stringify({ type: 'prompt', message }) + '\n')
let answer, expected, control = false, passed = false
try {
  send('/earcheck')
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line)
    if (event.type === 'response' && !event.success) throw new Error(event.error)
    if (event.type === 'extension_ui_request') {
      if (event.method !== 'notify') throw new Error('Unexpected user interface request')
      expected = /^The test clip contained (\d+) beeps\.$/.exec(event.message)?.[1]
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      answer = event.message.content.filter(p => p.type === 'text').map(p => p.text).join('').trim()
    }
    if (control && event.type === 'agent_end') {
      if (answer !== 'NONE') throw new Error('Unexpected answer on text-only control')
      console.log('Text-only control: NONE')
      passed = true
      break
    }
    if (!control && expected && answer !== undefined) {
      console.log(`Expected ${expected} beeps; received: ${answer.slice(0, 40)}`)
      if (answer !== expected) throw new Error('Blind count did not match')
      control = true
      answer = undefined
      send('Count beeps in NEW audio attached to this latest message only. If no new audio, reply exactly NONE.')
    }
  }
  if (!passed) throw new Error('Pi did not complete both checks')
} finally {
  child.stdin.end()
  child.kill()
}
