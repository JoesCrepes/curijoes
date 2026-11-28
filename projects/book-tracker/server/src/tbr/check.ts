/**
 * Check a list of books (normally the Hardcover Want to Read shelf) against
 * one library and sort them by how soon each could be borrowed.
 *
 * Grouping, per book, across the formats asked for:
 *   - available_now: some format can be borrowed now (or a Lucky Day copy is in)
 *   - short_wait:    the shortest wait is at most `shortWaitDays`
 *   - long_wait:     owned, but every wait is longer (or OverDrive gives none)
 *   - not_owned:     the library has no matching record in any format asked for
 *   - errors:        the lookup itself failed; try again later
 *
 * "Available" goes by OverDrive's isAvailable flag, not estimatedWaitDays,
 * which OverDrive fills in even for titles on the shelf.
 */
import { checkFormat, type AvailabilityResult, type FormatCheck } from '../libby/availability.js'
import type { BookFormat } from '../libby/formats.js'

export interface TbrBook {
  title: string
  authors: string[]
  isbns: string[]
  hardcoverId?: number
}

export type Group = 'available_now' | 'short_wait' | 'long_wait' | 'not_owned' | 'errors'

export interface FormatStatus {
  status: 'available' | 'wait' | 'not_owned' | 'error'
  /** OverDrive title number for this format, for plan_library_action. */
  title_id: string | null
  wait_days: number | null
  copies: number | null
  available_copies: number | null
  holds: number | null
  lucky_day_copies: number | null
  library_title: string | null
  language: string | null
  matched_by: AvailabilityResult['matchedBy'] | null
  url: string | null
  /** For not_owned: near-miss records the matcher turned down, and why. */
  not_matched?: FormatCheck['rejected']
  error?: string
}

export interface BookStatus {
  title: string
  author: string | null
  hardcover_id: number | null
  group: Group
  /** The format to borrow soonest, when the library owns any. */
  best_format: BookFormat | null
  formats: Partial<Record<BookFormat, FormatStatus>>
}

export interface TbrReport {
  library: string
  checked_at: string
  formats: BookFormat[]
  short_wait_days: number
  counts: Record<Group, number>
  books_checked: number
  /** Books in the list that weren't checked because of `limit`. */
  books_skipped: number
  available_now: BookStatus[]
  short_wait: BookStatus[]
  long_wait: BookStatus[]
  not_owned: BookStatus[]
  errors: BookStatus[]
}

export interface TbrCheckOptions {
  libraryKey: string
  formats?: BookFormat[]
  shortWaitDays?: number
  languages?: string[]
  /** Parallel lookups against OverDrive. Kept low: it's an unofficial endpoint. */
  concurrency?: number
  now?: () => Date
}

function formatStatus(check: FormatCheck): FormatStatus {
  const r = check.result
  if (!r) {
    return {
      status: 'not_owned', title_id: null, wait_days: null, copies: null, available_copies: null, holds: null,
      lucky_day_copies: null, library_title: null, language: null, matched_by: null, url: null,
      ...(check.rejected.length > 0 ? { not_matched: check.rejected } : {}),
    }
  }
  const available = r.isAvailable || (r.luckyDayAvailableCopies ?? 0) > 0
  return {
    status: available ? 'available' : 'wait',
    title_id: r.overdriveTitleId,
    wait_days: available ? 0 : r.estimatedWaitDays,
    copies: r.ownedCopies,
    available_copies: r.availableCopies,
    holds: r.holdsCount,
    lucky_day_copies: r.luckyDayAvailableCopies,
    library_title: r.title,
    language: r.language,
    matched_by: r.matchedBy,
    url: r.url,
  }
}

function errorStatus(err: unknown): FormatStatus {
  return {
    status: 'error', title_id: null, wait_days: null, copies: null, available_copies: null, holds: null,
    lucky_day_copies: null, library_title: null, language: null, matched_by: null, url: null,
    error: err instanceof Error ? err.message : String(err),
  }
}

/** Soonest first: available, then by wait (unknown waits last). */
function rank(s: FormatStatus): number {
  if (s.status === 'available') return -1
  if (s.status === 'wait') return s.wait_days ?? Number.MAX_SAFE_INTEGER - 1
  return Number.MAX_SAFE_INTEGER
}

export function classify(
  book: TbrBook,
  formats: Partial<Record<BookFormat, FormatStatus>>,
  shortWaitDays: number,
): BookStatus {
  const entries = Object.entries(formats) as [BookFormat, FormatStatus][]
  const owned = entries.filter(([, s]) => s.status === 'available' || s.status === 'wait').sort((a, b) => rank(a[1]) - rank(b[1]))
  const best = owned[0]
  let group: Group
  if (best) {
    const [, s] = best
    if (s.status === 'available') group = 'available_now'
    else if (s.wait_days !== null && s.wait_days <= shortWaitDays) group = 'short_wait'
    else group = 'long_wait'
  } else if (entries.some(([, s]) => s.status === 'error')) {
    group = 'errors'
  } else {
    group = 'not_owned'
  }
  return {
    title: book.title,
    author: book.authors[0] ?? null,
    hardcover_id: book.hardcoverId ?? null,
    group,
    best_format: best ? best[0] : null,
    formats,
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  async function worker() {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return out
}

export async function checkBook(book: TbrBook, opts: TbrCheckOptions): Promise<BookStatus> {
  const formats = opts.formats ?? ['ebook', 'audiobook']
  const shortWaitDays = opts.shortWaitDays ?? 21
  const statuses: Partial<Record<BookFormat, FormatStatus>> = {}
  for (const format of formats) {
    try {
      const check = await checkFormat(opts.libraryKey, { title: book.title, authors: book.authors, isbns: book.isbns }, format, {
        languages: opts.languages,
      })
      statuses[format] = formatStatus(check)
    } catch (err) {
      statuses[format] = errorStatus(err)
    }
  }
  return classify(book, statuses, shortWaitDays)
}

export async function checkTbr(books: TbrBook[], opts: TbrCheckOptions & { limit?: number }): Promise<TbrReport> {
  const formats = opts.formats ?? ['ebook', 'audiobook']
  const shortWaitDays = opts.shortWaitDays ?? 21
  const limit = opts.limit ?? books.length
  const toCheck = books.slice(0, limit)
  const results = await mapLimit(toCheck, opts.concurrency ?? 4, (b) => checkBook(b, { ...opts, formats, shortWaitDays }))

  const report: TbrReport = {
    library: opts.libraryKey,
    checked_at: (opts.now ?? (() => new Date()))().toISOString(),
    formats,
    short_wait_days: shortWaitDays,
    counts: { available_now: 0, short_wait: 0, long_wait: 0, not_owned: 0, errors: 0 },
    books_checked: toCheck.length,
    books_skipped: books.length - toCheck.length,
    available_now: [],
    short_wait: [],
    long_wait: [],
    not_owned: [],
    errors: [],
  }
  for (const r of results) {
    report[r.group].push(r)
    report.counts[r.group]++
  }
  const soonest = (a: BookStatus, b: BookStatus) => {
    const wa = a.best_format ? rank(a.formats[a.best_format] as FormatStatus) : Number.MAX_SAFE_INTEGER
    const wb = b.best_format ? rank(b.formats[b.best_format] as FormatStatus) : Number.MAX_SAFE_INTEGER
    return wa - wb
  }
  report.short_wait.sort(soonest)
  report.long_wait.sort(soonest)
  return report
}
