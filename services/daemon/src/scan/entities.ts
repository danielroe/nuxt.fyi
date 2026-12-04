const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: '\'',
  gt: '>',
  lt: '<',
  nbsp: '\u00A0',
  quot: '"',
  hellip: '\u2026',
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  laquo: '\u00AB',
  raquo: '\u00BB',
  bull: '\u2022',
  middot: '\u00B7',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  euro: '\u20AC',
  pound: '\u00A3',
  yen: '\u00A5',
  deg: '\u00B0',
  times: '\u00D7',
}

const ENTITY = /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g

function isScalarValue(codePoint: number): boolean {
  return codePoint > 0 && codePoint <= 0x10FFFF && (codePoint < 0xD800 || codePoint > 0xDFFF)
}

/**
 * Decodes HTML character references (named, decimal and hex numeric) in `text`.
 *
 * A single left-to-right pass, so `&amp;lt;` becomes `&lt;` rather than `<`. Named
 * references outside the table, numeric references to a non-scalar code point, and
 * anything without a terminating semicolon are returned unchanged.
 */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(ENTITY, (match, decimal: string | undefined, hex: string | undefined, named: string | undefined) => {
    if (named) return Object.hasOwn(NAMED_ENTITIES, named) ? NAMED_ENTITIES[named]! : match
    const codePoint = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex!, 16)
    return isScalarValue(codePoint) ? String.fromCodePoint(codePoint) : match
  })
}
