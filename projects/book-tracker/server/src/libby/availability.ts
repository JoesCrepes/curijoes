import { getAvailability, searchMedia, type ThunderMediaItem } from './client.js'
import { formatQueryParam, type BookFormat } from './formats.js'
import { pickMatch, titleKey, type BookQuery, type MatchReason, type MatchResult } from './matching.js'

export interface AvailabilityResult {
  overdriveTitleId: string
  /** The library's title for the record we matched, which can differ from the query. */
  title: string
  isOwned: boolean
  isAvailable: boolean
  ownedCopies: number | null
  availableCopies: number | null
  holdsCount: number | null
  estimatedWaitDays: number | null
  /** Lucky Day copies: borrowable now, no holds, short loan. Not every library has them. */
  luckyDayAvailableCopies: number | null
  matchedBy: MatchReason
  language: string | null
  /** The title's page on the library's OverDrive site (no sign-in needed to view). */
  url: string
}

export interface FormatCheck {
  result: AvailabilityResult | null
  /** Why near-miss hits were turned down, when nothing matched. */
  rejected: MatchResult['rejected']
  /** How many search calls this took (for rate budgeting). */
  searches: number
}

export interface CheckOptions {
  /** ISO 639-1 codes accepted for a title/author match. Default: English. */
  languages?: string[]
  perPage?: number
}

export function titleUrl(libraryKey: string, overdriveTitleId: string): string {
  return `https://${encodeURIComponent(libraryKey)}.overdrive.com/media/${encodeURIComponent(overdriveTitleId)}`
}

async function toResult(libraryKey: string, match: ThunderMediaItem, matchedBy: MatchReason): Promise<AvailabilityResult> {
  // Search hits normally carry availability inline; fall back to the
  // dedicated endpoint when they don't.
  let { ownedCopies, availableCopies, holdsCount, estimatedWaitDays, isAvailable, isOwned } = match
  if (ownedCopies === undefined || availableCopies === undefined) {
    const avail = await getAvailability(libraryKey, match.id)
    ;({ ownedCopies, availableCopies, holdsCount, estimatedWaitDays, isAvailable, isOwned } = avail)
  }
  return {
    overdriveTitleId: match.id,
    title: match.subtitle ? `${match.title}: ${match.subtitle}` : match.title,
    isOwned: isOwned ?? true,
    isAvailable: isAvailable ?? false,
    ownedCopies: ownedCopies ?? null,
    availableCopies: availableCopies ?? null,
    holdsCount: holdsCount ?? null,
    estimatedWaitDays: estimatedWaitDays ?? null,
    luckyDayAvailableCopies: match.luckyDayAvailableCopies ?? null,
    matchedBy,
    language: match.languages?.[0]?.name ?? null,
    url: titleUrl(libraryKey, match.id),
  }
}

/**
 * Look one book up in one library in one format, matching on ISBN or on
 * title + author + language (see matching.ts). Searches "title author"
 * first, then the title alone if that finds nothing, because OverDrive's
 * relevance ranking sometimes buries the right record under the author's
 * other books.
 */
export async function checkFormat(
  libraryKey: string,
  book: BookQuery,
  format: BookFormat,
  opts: CheckOptions = {},
): Promise<FormatCheck> {
  const perPage = opts.perPage ?? 24
  const mainTitle = book.title.split(':')[0]?.trim() || book.title
  const author = book.authors?.[0]
  const queries = author ? [`${mainTitle} ${author}`, mainTitle] : [mainTitle]

  let searches = 0
  let last: MatchResult = { item: null, matchedBy: null, alternates: [], rejected: [] }
  for (const query of queries) {
    if (!titleKey(query)) continue
    const items = await searchMedia(libraryKey, query, { format: formatQueryParam(format), perPage })
    searches++
    last = pickMatch(items, book, format, opts.languages)
    if (last.item && last.matchedBy) {
      return { result: await toResult(libraryKey, last.item, last.matchedBy), rejected: [], searches }
    }
  }
  return { result: null, rejected: last.rejected, searches }
}

/**
 * Search one library for a title in a given format and return its
 * availability, or null if the library doesn't own that book in that format.
 * Kept for the local app's routes; `author` may hold several names.
 */
export async function checkAvailability(
  libraryKey: string,
  book: { title: string; author?: string | null; authors?: string[]; isbns?: string[] },
  format: BookFormat,
  opts: CheckOptions = {},
): Promise<AvailabilityResult | null> {
  const authors = book.authors ?? (book.author ? [book.author] : [])
  const { result } = await checkFormat(libraryKey, { title: book.title, authors, isbns: book.isbns }, format, opts)
  return result
}
