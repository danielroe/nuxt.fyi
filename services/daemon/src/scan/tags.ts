export interface ParsedTag {
  attrs: Map<string, string>
  end: number
}

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

function matchesTagName(html: string, start: number, lowerTag: string): boolean {
  if (start + lowerTag.length > html.length) return false
  for (let k = 0; k < lowerTag.length; k++) {
    let c = html.charCodeAt(start + k)
    if (c >= 65 && c <= 90) c |= 32
    if (c !== lowerTag.charCodeAt(k)) return false
  }
  const next = html.charCodeAt(start + lowerTag.length)
  return Number.isNaN(next) || next === 62 || next === 47 || isAsciiWhitespace(next)
}

export function* iterTags(html: string, tagName: string): Generator<ParsedTag> {
  const lowerTag = tagName.toLowerCase()
  const len = html.length
  let i = 0
  while (i < len) {
    const lt = html.indexOf('<', i)
    if (lt === -1) break
    const nameStart = lt + 1
    if (!matchesTagName(html, nameStart, lowerTag)) {
      i = nameStart
      continue
    }

    let j = nameStart + lowerTag.length
    const attrs = new Map<string, string>()
    let closed = false

    while (j < len) {
      let c = html.charCodeAt(j)
      while (j < len && (isAsciiWhitespace(c) || c === 47)) {
        j++
        c = html.charCodeAt(j)
      }
      if (j >= len) break
      if (c === 62) {
        closed = true
        j++
        break
      }
      if (c === 60) break

      const attrStart = j
      while (j < len) {
        c = html.charCodeAt(j)
        if (isAsciiWhitespace(c) || c === 61 || c === 62 || c === 60 || c === 47) break
        j++
      }
      const attrName = html.slice(attrStart, j).toLowerCase()

      while (j < len && isAsciiWhitespace(html.charCodeAt(j))) j++

      let value = ''
      if (j < len && html.charCodeAt(j) === 61) {
        j++
        while (j < len && isAsciiWhitespace(html.charCodeAt(j))) j++
        if (j < len) {
          const q = html.charCodeAt(j)
          if (q === 34 || q === 39) {
            const close = html.indexOf(html[j]!, j + 1)
            if (close === -1) {
              j = len
              break
            }
            value = html.slice(j + 1, close)
            j = close + 1
          }
          else {
            const valStart = j
            while (j < len) {
              const vc = html.charCodeAt(j)
              if (isAsciiWhitespace(vc) || vc === 62 || vc === 60) break
              j++
            }
            value = html.slice(valStart, j)
          }
        }
      }

      if (attrName && !attrs.has(attrName)) attrs.set(attrName, value)
    }

    if (closed) yield { attrs, end: j }
    i = j
  }
}

export function extractTitle(html: string): string | null {
  for (const { end } of iterTags(html, 'title')) {
    const limit = Math.min(html.length, end + 301)
    let lt = -1
    for (let k = end; k < limit; k++) {
      if (html.charCodeAt(k) === 60) {
        lt = k
        break
      }
    }
    if (lt !== -1 && html.slice(lt, lt + 7).toLowerCase() === '</title') {
      let close = lt + 7
      while (close < html.length && isAsciiWhitespace(html.charCodeAt(close))) close++
      if (close < html.length && html.charCodeAt(close) === 62) {
        return html.slice(end, lt).trim()
      }
    }
  }
  return null
}
