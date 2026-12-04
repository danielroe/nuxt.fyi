import type { VisionResult } from '../src/vision.ts'

/** One image to classify, as produced by whatever sampled the production data. */
export interface ManifestEntry {
  /** Stable identifier for the image, e.g. its ImageKit screenshot key. */
  key: string
  /** Where to fetch the image bytes from. Cached by URL, so reruns skip the download. */
  url: string
  domain: string
  kind: 'screenshot' | 'og-image'
  /** Page the image came from, used to give the model the same context production does. */
  pageUrl?: string
  /** The legacy nsfwjs verdict for this image, when the row had one. */
  oldLabel: VisionResult['safety'] | null
}

export interface EvalRow {
  key: string
  domain: string
  kind: ManifestEntry['kind']
  oldLabel: ManifestEntry['oldLabel']
  result: VisionResult | null
  finishReason: string | null
  /** Null when the image itself could not be fetched. */
  latencyMs: number
  inputTokens: number | null
  outputTokens: number | null
}

export interface EvalResults {
  model: string
  generatedAt: string
  images: number
  rows: EvalRow[]
}
