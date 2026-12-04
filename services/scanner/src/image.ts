import sharp from 'sharp'

/** Longest edge, in pixels, of an image sent to the vision model. */
export const MAX_IMAGE_EDGE = 2048

const JPEG_QUALITY = 85

export interface PreparedImage {
  bytes: Uint8Array
  mediaType: string
}

/**
 * Downscales images whose longest edge exceeds `MAX_IMAGE_EDGE`, re-encoding them as JPEG.
 * Images within the bound, and bytes that cannot be decoded, are returned unchanged.
 */
export async function boundImageSize(bytes: Uint8Array, mediaType: string): Promise<PreparedImage> {
  let width = 0
  let height = 0
  try {
    const metadata = await sharp(bytes).metadata()
    width = metadata.width ?? 0
    height = metadata.height ?? 0
  }
  catch {
    return { bytes, mediaType }
  }
  if (!width || !height || Math.max(width, height) <= MAX_IMAGE_EDGE) return { bytes, mediaType }
  try {
    const resized = await sharp(bytes)
      .autoOrient()
      .resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: 'inside' })
      .jpeg({ quality: JPEG_QUALITY })
      .toBuffer()
    return { bytes: new Uint8Array(resized), mediaType: 'image/jpeg' }
  }
  catch {
    return { bytes, mediaType }
  }
}
