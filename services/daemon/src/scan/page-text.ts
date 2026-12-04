import { extractMeta } from './html.ts'

/** Longest page text sent to the scanner's classifier, in characters. */
export const MAX_PAGE_TEXT_LENGTH = 2000

const NON_TEXT_ELEMENTS = /<(script|style|noscript|template|svg|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi
const UNTERMINATED_RAW_TEXT = /<(?:script|style|title)\b[^>]*>[\s\S]*$/i

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
  nbsp: ' ',
}

/**
 * Reads the title, meta description, Open Graph title and description and a leading slice
 * of the body text from server-rendered HTML as labelled lines, capped at
 * `MAX_PAGE_TEXT_LENGTH`. Content rendered only on the client is absent.
 */
export function pageTextFromHtml(html: string): string {
  const lines: string[] = []
  const seen = new Set<string>()
  const add = (label: string, value: string | null | undefined): void => {
    const text = collapse(decodeEntities(value ?? ''))
    if (!text || seen.has(text)) return
    seen.add(text)
    lines.push(`${label}: ${text}`)
  }
  add('Title', html.match(/<title[^>]*>([\s\S]{0,500}?)<\/title>/i)?.[1])
  add('Description', extractMeta(html, 'description'))
  add('og:title', extractMeta(html, 'og:title'))
  add('og:description', extractMeta(html, 'og:description'))
  const body = bodyText(html).slice(0, MAX_PAGE_TEXT_LENGTH)
  if (body) lines.push(`Body text: ${body}`)
  return lines.join('\n').slice(0, MAX_PAGE_TEXT_LENGTH).trim()
}

function bodyText(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(NON_TEXT_ELEMENTS, ' ')
    .replace(UNTERMINATED_RAW_TEXT, ' ')
    .replace(/<[^>]*>/g, ' ')
  return collapse(decodeEntities(text))
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10)
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match
  })
}

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}
