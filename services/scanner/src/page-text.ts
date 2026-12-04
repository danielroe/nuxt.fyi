/** Longest page text handed to the vision model, in characters. */
export const MAX_PAGE_TEXT_LENGTH = 2000

/**
 * The part of a Playwright page needed to read its text. Kept structural so callers that
 * only need the extraction (the eval harness) do not pull in the browser launcher.
 */
export interface PageTextSource {
  evaluate: <T>(fn: () => T) => Promise<T>
}

interface PageTextFields {
  title: string
  description: string
  ogTitle: string
  ogDescription: string
  body: string
}

/**
 * Reads the title, meta description, Open Graph title and description and a leading slice
 * of the visible body text from `page`. Returns an empty string when the page cannot be
 * read.
 */
export async function extractPageText(page: PageTextSource): Promise<string> {
  try {
    const fields = await page.evaluate((): PageTextFields => {
      const meta = (selector: string): string =>
        document.querySelector<HTMLMetaElement>(selector)?.content ?? ''
      return {
        title: document.title,
        description: meta('meta[name="description"]'),
        ogTitle: meta('meta[property="og:title"]'),
        ogDescription: meta('meta[property="og:description"]'),
        body: document.body?.innerText ?? '',
      }
    })
    return composePageText(fields)
  }
  catch {
    return ''
  }
}

/**
 * Joins the extracted fields into labelled lines, dropping empty and duplicate values, and
 * caps the result at `MAX_PAGE_TEXT_LENGTH`. Body text comes last so a long page cannot
 * displace the metadata.
 */
export function composePageText(fields: PageTextFields): string {
  const lines: string[] = []
  const seen = new Set<string>()
  const add = (label: string, value: string): void => {
    const text = collapse(value)
    if (!text || seen.has(text)) return
    seen.add(text)
    lines.push(`${label}: ${text}`)
  }
  add('Title', fields.title)
  add('Description', fields.description)
  add('og:title', fields.ogTitle)
  add('og:description', fields.ogDescription)
  const body = collapse(fields.body).slice(0, MAX_PAGE_TEXT_LENGTH)
  if (body) lines.push(`Body text: ${body}`)
  return lines.join('\n').slice(0, MAX_PAGE_TEXT_LENGTH).trim()
}

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}
