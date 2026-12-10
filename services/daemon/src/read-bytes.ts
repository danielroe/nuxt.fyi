export async function readResponseBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!res.headers.get('content-encoding')) {
    const header = res.headers.get('content-length')
    if (header !== null && header.trim() !== '') {
      const declared = Number(header)
      if (Number.isFinite(declared) && declared > maxBytes) {
        try { await res.body?.cancel() } catch { /* noop */ }
        return null
      }
    }
  }

  if (!res.body) return new Uint8Array()

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > maxBytes) {
        try { await reader.cancel() } catch { /* noop */ }
        return null
      }
      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}
