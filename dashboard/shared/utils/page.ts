export const PAGE_SIZE = 30

const MAX_SAFE_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / PAGE_SIZE)

export function parsePage(raw: unknown): number {
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_SAFE_PAGE ? n : 1
}
