import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { makeProbe } from '../src/probe.mjs'

const { wav, count } = makeProbe()
const dir = await mkdtemp(join(tmpdir(), 'kalfa-probe-'))
const file = join(dir, 'probe.wav')
await writeFile(file, wav, { flag: 'wx', mode: 0o600 })
console.log(file)
const prompt = createInterface({ input: process.stdin, output: process.stdout })
try {
  const answer = await prompt.question('How many beeps? ')
  if (answer.trim() === String(count)) {
    console.log('Correct')
  } else {
    console.log(`Expected ${count}`)
    process.exitCode = 1
  }
} finally {
  prompt.close()
}
