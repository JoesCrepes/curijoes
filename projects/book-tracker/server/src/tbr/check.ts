/**
 * Check a list of books (normally the Hardcover Want to Read shelf) against
 * one or more libraries and sort them by how soon each could be borrowed.
 *
 * Several libraries (one per library card): each format is looked up library
 * by library, in the order given, and the first library that can lend it now
 * wins; otherwise the shortest wait wins. Libraries after one that has it now
 * aren't asked, to keep requests down. Other libraries that own it are listed
 * under other_libraries. A library whose catalog can't be reached at the start
 * is left out and listed in libraries_skipped, rather than failing every book.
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
import { searchMedia } from '../libby/client.js'
import type { BookFormat } from '../libby/formats.js'

export interface TbrBook {
  title: string
  authors: string[]
  isbns: string[]
  hardcoverId?: number
}

export type Group = 'available_now' | 'short_wait' | 'long_wait' | 'not_owned' | 'errors'

/** Another library that owns the same format, or couldn't be checked. */
export interface OtherLibrary {
  library: string
  status: 'available' | 'wait' | 'error'
  title_id: string | null
  wait_days: number | null
  holds: number | null
  url: string | null
  error?: string
}

export interface FormatStatus {
  status: 'available' | 'wait' | 'not_owned' | 'error'
  /** The library this status is for: the one to borrow or hold from. */
  library: string | null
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
  /** Checking several libraries: the others that own it (or failed), best first. */
  other_libraries?: OtherLibrary[]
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
  /** Libraries that couldn't be reached and weren't checked (check_book only). */
  libraries_skipped?: SkippedLibrary[]
}

export interface SkippedLibrary {
  library: string
  error: string
}

export interface TbrReport {
  /** The first library checked (kept for older callers). */
  library: string
  libraries: string[]
  libraries_skipped: SkippedLibrary[]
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
  /** One library. */
  libraryKey?: string
  /** Several libraries, checked in this order; wins over libraryKey. */
  libraryKeys?: string[]
  formats?: BookFormat[]
  shortWaitDays?: number
  languages?: string[]
  /** Parallel lookups against OverDrive. Kept low: it's an unofficial endpoint. */
  concurrency?: number
  now?: () => Date
}

function formatStatus(library: string, check: FormatCheck): FormatStatus {
  const r = check.result
  if (!r) {
    return {
      status: 'not_owned', library, title_id: null, wait_days: null, copies: null, available_copies: null, holds: null,
      lucky_day_copies: null, library_title: null, language: null, matched_by: null, url: null,
      ...(check.rejected.length > 0 ? { not_matched: check.rejected } : {}),
    }
  }
  const available = r.isAvailable || (r.luckyDayAvailableCopies ?? 0) > 0
  return {
    status: available ? 'available' : 'wait',
    library,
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

function errorStatus(library: string, err: unknown): FormatStatus {
  return {
    status: 'error', library, title_id: null, wait_days: null, copies: null, available_copies: null, holds: null,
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

function librariesOf(opts: TbrCheckOptions): string[] {
  const keys = opts.libraryKeys?.length ? opts.libraryKeys : [opts.libraryKey ?? 'dclibrary']
  return [...new Set(keys)]
}

/** One cheap search per library, so a wrong key or a library that's down is reported once, not per book. */
export async function probeLibraries(keys: string[]): Promise<{ ok: string[]; skipped: SkippedLibrary[] }> {
  if (keys.length < 2) return { ok: keys, skipped: [] } // one library: its errors show per book, as before
  const results = await Promise.all(
    keys.map(async (library) => {
      try {
        await searchMedia(library, 'the', { perPage: 1 })
        return { library, error: null }
      } catch (err) {
        return { library, error: err instanceof Error ? err.message : String(err) }
      }
    }),
  )
  return {
    ok: results.filter((r) => r.error === null).map((r) => r.library),
    skipped: results.filter((r) => r.error !== null).map((r) => ({ library: r.library, error: r.error as string })),
  }
}

function other(s: FormatStatus): OtherLibrary {
  return {
    library: s.library ?? '', status: s.status as OtherLibrary['status'], title_id: s.title_id, wait_days: s.wait_days,
    holds: s.holds, url: s.url, ...(s.error ? { error: s.error } : {}),
  }
}

/** One format across libraries in order: stop at the first that can lend it now, else take the shortest wait. */
async function checkFormatAcross(book: TbrBook, format: BookFormat, libraries: string[], opts: TbrCheckOptions): Promise<FormatStatus> {
  const seen: FormatStatus[] = []
  for (const library of libraries) {
    let s: FormatStatus
    try {
      const check = await checkFormat(library, { title: book.title, authors: book.authors, isbns: book.isbns }, format, {
        languages: opts.languages,
      })
      s = formatStatus(library, check)
    } catch (err) {
      s = errorStatus(library, err)
    }
    seen.push(s)
    if (s.status === 'available') break
  }
  if (seen.length === 1) return seen[0] as FormatStatus
  const owned = seen.filter((s) => s.status === 'available' || s.status === 'wait').sort((a, b) => rank(a) - rank(b))
  const failed = seen.filter((s) => s.status === 'error')
  const best = owned[0] ?? failed[0] ?? (seen[0] as FormatStatus) // nobody owns it: the first library's not_owned
  const others = [...owned.slice(1), ...failed.filter((s) => s !== best)].map(other)
  if (best.status === 'error' && failed.length > 1) {
    best.error = failed.map((s) => `${s.library}: ${s.error}`).join('; ')
  }
  return others.length ? { ...best, other_libraries: others } : best
}

async function checkBookAt(book: TbrBook, libraries: string[], opts: TbrCheckOptions): Promise<BookStatus> {
  const formats = opts.formats ?? ['ebook', 'audiobook']
  const shortWaitDays = opts.shortWaitDays ?? 21
  const statuses: Partial<Record<BookFormat, FormatStatus>> = {}
  const results = await Promise.all(formats.map((f) => checkFormatAcross(book, f, libraries, opts)))
  formats.forEach((f, i) => { statuses[f] = results[i] })
  return classify(book, statuses, shortWaitDays)
}

export async function checkBook(book: TbrBook, opts: TbrCheckOptions): Promise<BookStatus> {
  const { ok, skipped } = await probeLibraries(librariesOf(opts))
  const status = await checkBookAt(book, ok, opts)
  return skipped.length ? { ...status, libraries_skipped: skipped } : status
}

export async function checkTbr(books: TbrBook[], opts: TbrCheckOptions & { limit?: number }): Promise<TbrReport> {
  const formats = opts.formats ?? ['ebook', 'audiobook']
  const shortWaitDays = opts.shortWaitDays ?? 21
  const limit = opts.limit ?? books.length
  const toCheck = books.slice(0, limit)
  const asked = librariesOf(opts)
  const { ok, skipped } = await probeLibraries(asked)
  const results = ok.length
    ? await mapLimit(toCheck, opts.concurrency ?? (ok.length > 1 ? 6 : 4), (b) =>
        checkBookAt(b, ok, { ...opts, formats, shortWaitDays }))
    : []

  const report: TbrReport = {
    library: ok[0] ?? asked[0] ?? '',
    libraries: ok,
    libraries_skipped: skipped,
    checked_at: (opts.now ?? (() => new Date()))().toISOString(),
    formats,
    short_wait_days: shortWaitDays,
    counts: { available_now: 0, short_wait: 0, long_wait: 0, not_owned: 0, errors: 0 },
    books_checked: results.length,
    books_skipped: books.length - results.length,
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
