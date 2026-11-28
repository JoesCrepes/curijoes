/**
 * Decide which OverDrive search hit (if any) is the book we asked about.
 *
 * OverDrive's catalog search is fuzzy: "project hail mary weir" filtered to
 * audiobooks returns the Spanish "Proyecto Hail Mary" and an unrelated
 * thriller when DC Public Library doesn't own the English audiobook. Taking
 * the first hit (the old behavior) reports a book as available when it
 * isn't. So a hit only counts when it is provably the same book:
 *
 *   1. an ISBN on the hit matches one of the book's known ISBNs, or
 *   2. its title matches (ignoring punctuation, leading articles and
 *      subtitles, unless both sides have real subtitles that disagree, as in
 *      "Abarat: Absolute Midnight" vs "Abarat: The First Book of Hours"), an
 *      author matches by surname, and its language is one we accept.
 *
 * Anything else is "not owned", with the rejected hits listed so a human can
 * see why (e.g. "Spanish edition only").
 *
 * No network here; pure functions so the rules are easy to test.
 */
import type { ThunderMediaItem } from './client.js'
import { classifyFormatId, type BookFormat } from './formats.js'

export interface BookQuery {
  title: string
  /** Author names, primary author first. */
  authors?: string[]
  /** Any ISBN-10/13 the book is known by, in any edition and format. */
  isbns?: string[]
}

export type MatchReason = 'isbn' | 'title_author'

export interface MatchResult {
  item: ThunderMediaItem | null
  matchedBy: MatchReason | null
  /** Other hits for the same format that matched as the same book (extra copies or editions). */
  alternates: ThunderMediaItem[]
  /** Hits that were not this book, with why. Only filled when nothing matched. */
  rejected: { title: string; author: string | null; language: string | null; reason: string }[]
}

// ---- normalizing -----------------------------------------------------------

const ARTICLES = /^(the|a|an)\s+/

/** Lowercase, strip accents and punctuation, collapse spaces. */
export function normalizeText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

/** Title without subtitle ("Dune: Deluxe Edition" -> "dune") or leading article. */
export function titleKey(title: string): string {
  const main = title.split(/[:(\[]| - /)[0] ?? title
  return normalizeText(main).replace(ARTICLES, '')
}

// Subtitles that say what kind of book it is, not which book.
const GENERIC_SUBTITLE = /^(a |an |the )?(novel|novella|memoir|thriller|mystery|romance|story|stories|novel in stories|short stories|collection|poems|essays|true story|biography)\b|\b(edition|unabridged|abridged|anniversary|reissue|book club)\b/
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'for', 'with', 'from', 'book', 'novel', 'one', 'two', 'three'])

/** The subtitle: the item's own field, else what follows the first colon. Empty when none. */
export function subtitleKey(title: string, subtitle?: string): string {
  const raw = subtitle ?? (title.includes(':') ? title.slice(title.indexOf(':') + 1) : '')
  return normalizeText(raw)
}

/**
 * False only when both subtitles name something specific and share little,
 * which means two books in one series rather than two editions of one book.
 */
export function subtitlesAgree(a: string, b: string): boolean {
  if (!a || !b || a === b) return true
  if (GENERIC_SUBTITLE.test(a) || GENERIC_SUBTITLE.test(b)) return true
  const words = (s: string) => new Set(s.split(' ').filter((w) => w.length > 1 && !STOP.has(w)))
  const wa = words(a)
  const wb = words(b)
  if (wa.size === 0 || wb.size === 0) return true
  const shared = [...wa].filter((w) => wb.has(w)).length
  return shared / Math.min(wa.size, wb.size) >= 0.5
}

/** Last word of a name, normalized ("Andy Weir" -> "weir"; "Weir, Andy" -> "weir"). */
export function surnameKey(name: string): string {
  const flipped = name.includes(',') ? name.split(',')[0] : name
  const words = normalizeText(flipped ?? '').split(' ').filter((w) => !/^(jr|sr|ii|iii|iv)$/.test(w))
  return words[words.length - 1] ?? ''
}

/** Digits (and a trailing X) only; ISBN-10s converted to ISBN-13 so both forms compare. */
export function normalizeIsbn(raw: string): string | null {
  const s = raw.replace(/[^0-9Xx]/g, '').toUpperCase()
  if (/^\d{13}$/.test(s)) return s
  if (/^\d{9}[\dX]$/.test(s)) {
    const core = `978${s.slice(0, 9)}`
    const sum = [...core].reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0)
    return `${core}${(10 - (sum % 10)) % 10}`
  }
  return null
}

export function itemIsbns(item: ThunderMediaItem): Set<string> {
  const out = new Set<string>()
  for (const f of item.formats ?? []) {
    const candidates = [f.isbn, ...(f.identifiers ?? []).filter((i) => i.type === 'ISBN').map((i) => i.value)]
    for (const c of candidates) {
      const n = c ? normalizeIsbn(c) : null
      if (n) out.add(n)
    }
  }
  return out
}

/** The item's own format: its media type when OverDrive gives one, else its format ids. */
export function itemFormat(item: ThunderMediaItem): BookFormat | 'other' {
  const type = item.type?.id
  if (type === 'ebook' || type === 'audiobook') return type
  for (const f of item.formats ?? []) {
    const kind = classifyFormatId(f.id)
    if (kind !== 'other') return kind
  }
  return 'other'
}

function itemLanguages(item: ThunderMediaItem): string[] {
  return (item.languages ?? []).map((l) => l.id.toLowerCase())
}

function itemAuthors(item: ThunderMediaItem): string[] {
  const creators = item.creators ?? []
  const authors = creators.filter((c) => !c.role || /author|editor/i.test(c.role)).map((c) => c.name)
  if (authors.length > 0) return authors
  return item.firstCreatorName ? [item.firstCreatorName] : []
}

// ---- matching --------------------------------------------------------------

function titlesMatch(book: BookQuery, item: ThunderMediaItem): boolean {
  const wanted = titleKey(book.title)
  if (!wanted) return false
  if (!subtitlesAgree(subtitleKey(book.title), subtitleKey(item.title, item.subtitle))) return false
  const got = titleKey(item.title)
  if (got === wanted) return true
  // "Title: Subtitle" on one side and "Title" on the other already compare
  // equal; also accept OverDrive's sortTitle, which sometimes carries it.
  return item.sortTitle ? titleKey(item.sortTitle) === wanted : false
}

function authorsMatch(book: BookQuery, item: ThunderMediaItem): boolean {
  const wanted = new Set((book.authors ?? []).map(surnameKey).filter(Boolean))
  if (wanted.size === 0) return true // nothing to check against; title + language must carry it
  return itemAuthors(item).some((name) => wanted.has(surnameKey(name)))
}

function describe(item: ThunderMediaItem): { title: string; author: string | null; language: string | null } {
  return {
    title: item.title,
    author: itemAuthors(item)[0] ?? null,
    language: item.languages?.[0]?.name ?? null,
  }
}

/** Available first, then shortest wait, then most copies. */
function better(a: ThunderMediaItem, b: ThunderMediaItem): number {
  const avail = Number(Boolean(b.isAvailable)) - Number(Boolean(a.isAvailable))
  if (avail !== 0) return avail
  const wait = (a.estimatedWaitDays ?? Infinity) - (b.estimatedWaitDays ?? Infinity)
  if (wait !== 0 && Number.isFinite(wait)) return wait
  return (b.ownedCopies ?? 0) - (a.ownedCopies ?? 0)
}

/**
 * Pick the hit for `format` that is this book. `languages` are ISO 639-1
 * codes we accept for a title/author match (an ISBN match is trusted in any
 * language, since it names that exact edition).
 */
export function pickMatch(
  items: ThunderMediaItem[],
  book: BookQuery,
  format: BookFormat,
  languages: string[] = ['en'],
): MatchResult {
  const accepted = new Set(languages.map((l) => l.toLowerCase()))
  const wantedIsbns = new Set((book.isbns ?? []).map(normalizeIsbn).filter((x): x is string => Boolean(x)))
  const rejected: MatchResult['rejected'] = []
  const byIsbn: ThunderMediaItem[] = []
  const byTitle: ThunderMediaItem[] = []

  for (const item of items) {
    if (itemFormat(item) !== format) continue
    const isbns = itemIsbns(item)
    if ([...isbns].some((i) => wantedIsbns.has(i))) {
      byIsbn.push(item)
      continue
    }
    if (!titlesMatch(book, item)) {
      rejected.push({ ...describe(item), reason: 'different title' })
      continue
    }
    if (!authorsMatch(book, item)) {
      rejected.push({ ...describe(item), reason: 'different author' })
      continue
    }
    const langs = itemLanguages(item)
    if (accepted.size > 0 && langs.length > 0 && !langs.some((l) => accepted.has(l))) {
      rejected.push({ ...describe(item), reason: `language not accepted (${langs.join(', ')})` })
      continue
    }
    byTitle.push(item)
  }

  // Both kinds are the same book; a library can own several records of it
  // (publishers, editions), so report the one you could get soonest.
  const pool = [...byIsbn, ...byTitle]
  if (pool.length === 0) return { item: null, matchedBy: null, alternates: [], rejected: rejected.slice(0, 3) }
  const sorted = [...pool].sort(better)
  const best = sorted[0] ?? null
  return {
    item: best,
    matchedBy: best && byIsbn.includes(best) ? 'isbn' : 'title_author',
    alternates: sorted.slice(1),
    rejected: [],
  }
}
