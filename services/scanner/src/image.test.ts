import assert from 'node:assert/strict'
import { test } from 'node:test'
import sharp from 'sharp'
import { boundImageSize, MAX_IMAGE_EDGE } from './image.ts'

async function solid(width: number, height: number, format: 'png' | 'jpeg'): Promise<Uint8Array> {
  const pipeline = sharp({ create: { width, height, channels: 3, background: '#3b6ea5' } })
  const buffer = format === 'png' ? await pipeline.png().toBuffer() : await pipeline.jpeg().toBuffer()
  return new Uint8Array(buffer)
}

test('downscales an image whose longest edge is over the bound', async () => {
  const big = await solid(4096, 1024, 'png')
  const result = await boundImageSize(big, 'image/png')
  const metadata = await sharp(result.bytes).metadata()
  assert.equal(result.mediaType, 'image/jpeg')
  assert.equal(metadata.format, 'jpeg')
  assert.equal(metadata.width, MAX_IMAGE_EDGE)
  assert.equal(metadata.height, 512)
})

test('downscales by height when the image is portrait', async () => {
  const tall = await solid(1000, 3000, 'jpeg')
  const result = await boundImageSize(tall, 'image/jpeg')
  const metadata = await sharp(result.bytes).metadata()
  assert.equal(metadata.height, MAX_IMAGE_EDGE)
  assert.equal(metadata.width, 683)
})

test('passes a 1280x800 screenshot through untouched', async () => {
  const shot = await solid(1280, 800, 'jpeg')
  const result = await boundImageSize(shot, 'image/jpeg')
  assert.equal(result.mediaType, 'image/jpeg')
  assert.equal(Buffer.compare(Buffer.from(result.bytes), Buffer.from(shot)), 0)
})

test('passes an image at exactly the bound through untouched', async () => {
  const exact = await solid(2048, 1024, 'png')
  const result = await boundImageSize(exact, 'image/png')
  assert.equal(result.mediaType, 'image/png')
  assert.equal(Buffer.compare(Buffer.from(result.bytes), Buffer.from(exact)), 0)
})

test('passes bytes it cannot decode through unchanged', async () => {
  const junk = new Uint8Array([0x00, 0x01, 0x02, 0x03])
  const result = await boundImageSize(junk, 'image/jpeg')
  assert.equal(result.mediaType, 'image/jpeg')
  assert.deepEqual(result.bytes, junk)
})
