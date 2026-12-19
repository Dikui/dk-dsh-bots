import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shrink } from '../src/host/preview-worker.js'
import { previewImage } from '../src/host/preview.js'
import { PNG } from 'pngjs'

// ============================================================================
// 1. Browser Subsystem
// ============================================================================





// ============================================================================
// 2. Local Agents
// ============================================================================










// ============================================================================
// 3. Connectors
// ============================================================================

test('preview-worker handles Buffer and plain Uint8Array (including subarrays) and rejects >64MP PNG bombs', () => {
  const bomb = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bomb, 0)
  bomb.writeUInt32BE(13, 8)
  bomb.write('IHDR', 12, 'ascii')
  bomb.writeUInt32BE(20_000, 16)
  bomb.writeUInt32BE(20_000, 20)
  assert.throws(() => shrink(bomb, 'image/png', 512, 72), /max resolution|64MP/i)

  // Plain Uint8Array bomb (no Buffer methods) must also be rejected via DataView.
  const bombU8 = new Uint8Array(bomb.length)
  bombU8.set(bomb)
  assert.throws(() => shrink(bombU8, 'image/png', 512, 72), /max resolution|64MP/i)

  // Real valid PNG as plain Uint8Array and sliced subarray with non-zero byteOffset must shrink cleanly.
  const png = new PNG({ width: 32, height: 32 })
  png.data.fill(200)
  const pngBuf = PNG.sync.write(png)
  const padded = new Uint8Array(pngBuf.length + 7)
  padded.set(pngBuf, 5)
  const slice = padded.subarray(5, 5 + pngBuf.length)
  const out = shrink(slice, 'image/png', 16, 72)
  assert.ok(Buffer.isBuffer(out) && out.length > 0 && out[0] === 0xff && out[1] === 0xd8)
})

test('previewImage processes concurrent large PNG jobs cleanly through bounded queue', async () => {
  const png = new PNG({ width: 600, height: 600 })
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = (i * 13) & 255
    png.data[i + 1] = (i * 29) & 255
    png.data[i + 2] = (i * 53) & 255
    png.data[i + 3] = 255
  }
  const bytes = PNG.sync.write(png)
  assert.ok(bytes.length >= 100_000, 'test PNG must exceed PREVIEW_MIN_BYTES')
  const results = await Promise.all([
    previewImage(bytes, 'image/png'),
    previewImage(bytes, 'image/png'),
    previewImage(bytes, 'image/png'),
  ])
  for (const out of results) {
    assert.ok(Buffer.isBuffer(out) && out.length > 0 && out[0] === 0xff && out[1] === 0xd8)
  }
})




