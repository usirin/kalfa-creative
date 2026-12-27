import { randomInt } from 'node:crypto'

const rate = 24000
const burst = rate / 5
const slot = rate / 2
const frames = slot * 7

// The number of beeps must not leak through the file length or tags.
export function makeProbe(count = randomInt(2, 7)) {
  if (!Number.isInteger(count) || count < 2 || count > 6) {
    throw new RangeError('Expected two to six beeps')
  }
  const wav = Buffer.alloc(44 + frames * 2)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20) // PCM
  wav.writeUInt16LE(1, 22) // mono
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(frames * 2, 40)

  for (let n = 0; n < count; n++) {
    const start = slot * (n + 1)
    for (let i = 0; i < burst; i++) {
      const fade = Math.min(1, i / 240, (burst - 1 - i) / 240)
      const sample = Math.sin(2 * Math.PI * 800 * i / rate) * fade
      wav.writeInt16LE(Math.round(6000 * sample), 44 + 2 * (start + i))
    }
  }
  return { wav, count }
}
