import { config } from '../config.js'
import { BOOKS_BY_IDS_QUERY, BOOK_BY_ID_QUERY, ME_QUERY, SEARCH_BOOKS_QUERY, USER_BOOKS_BY_STATUS_QUERY } from './queries.js'
import type { HardcoverBook } from './types.js'

const ENDPOINT = 'https://api.hardcover.app/v1/graphql'

export class HardcoverError extends Error {
  constructor(
    message: string,
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = 'HardcoverError'
  }
}

async function hardcoverRequest<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  const token = config.hardcoverToken
  if (!token) throw new HardcoverError('HARDCOVER_API_TOKEN is not set')
  // Hardcover's account page hands out tokens that already include the
  // "Bearer " prefix; accept either form.
  const authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`

  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // Hardcover asks scripts to describe themselves in the user agent.
      'user-agent': 'curijoes-book-tracker (personal TBR availability check)',
      authorization,
    },
    body: JSON.stringify({ query, variables }),
  })

  if (!res.ok) {
    throw new HardcoverError(`Hardcover API HTTP ${res.status}`, await res.text())
  }

  const json = (await res.json()) as { data?: T; errors?: unknown }
  if (json.errors) {
    throw new HardcoverError('Hardcover API returned errors', json.errors)
  }
  if (!json.data) {
    throw new HardcoverError('Hardcover API returned no data')
  }
  return json.data
}

/**
 * Search is query-based only -- Hardcover has no server-side format filter,
 * so this just returns candidate book ids in relevance order. Fetch full
 * records with getBooksByIds() and filter client-side on edition format.
 */
export async function searchBooks(query: string, opts: { perPage?: number; page?: number } = {}): Promise<number[]> {
  const { perPage = 20, page = 1 } = opts
  const data = await hardcoverRequest<{ search: { ids: (string | number)[] | null } }>(SEARCH_BOOKS_QUERY, {
    query,
    perPage,
    page,
  })
  const ids = data.search.ids ?? []
  return ids.map((id) => Number(id)).filter((id) => Number.isFinite(id))
}

export async function getBooksByIds(ids: number[]): Promise<HardcoverBook[]> {
  if (ids.length === 0) return []
  const data = await hardcoverRequest<{ books: HardcoverBook[] }>(BOOKS_BY_IDS_QUERY, { ids })
  return data.books
}

export async function getBookById(id: number): Promise<HardcoverBook | null> {
  const data = await hardcoverRequest<{ books_by_pk: HardcoverBook | null }>(BOOK_BY_ID_QUERY, { id })
  return data.books_by_pk
}

export const WANT_TO_READ_STATUS = 1

export interface WantToReadBook {
  hardcoverId: number
  title: string
  subtitle: string | null
  authors: string[]
  /** Every ISBN across the book's editions, any format. */
  isbns: string[]
  dateAdded: string | null
}

interface UserBookRow {
  id: number
  date_added: string | null
  book: {
    id: number
    title: string
    subtitle: string | null
    contributions: { author: { name: string } | null }[] | null
    editions: { isbn_10: string | null; isbn_13: string | null }[] | null
  } | null
}

export async function getMyUserId(): Promise<number> {
  const data = await hardcoverRequest<{ me: { id: number }[] | { id: number } | null }>(ME_QUERY)
  const me = Array.isArray(data.me) ? data.me[0] : data.me
  if (!me) throw new HardcoverError('Hardcover returned no user for this token')
  return me.id
}

/**
 * The token owner's Want to Read shelf, newest first. Pages through
 * user_books 100 at a time (one rate-limited request each) up to `max`.
 */
export async function getWantToRead(opts: { max?: number; userId?: number } = {}): Promise<WantToReadBook[]> {
  const max = opts.max ?? 500
  const pageSize = Math.min(100, max)
  const userId = opts.userId ?? (await getMyUserId())
  const out: WantToReadBook[] = []
  for (let offset = 0; offset < max; offset += pageSize) {
    const data = await hardcoverRequest<{ user_books: UserBookRow[] }>(USER_BOOKS_BY_STATUS_QUERY, {
      userId,
      statusId: WANT_TO_READ_STATUS,
      limit: Math.min(pageSize, max - offset),
      offset,
    })
    for (const row of data.user_books) {
      if (!row.book) continue
      const isbns = new Set<string>()
      for (const e of row.book.editions ?? []) {
        if (e.isbn_13) isbns.add(e.isbn_13)
        if (e.isbn_10) isbns.add(e.isbn_10)
      }
      out.push({
        hardcoverId: row.book.id,
        title: row.book.title,
        subtitle: row.book.subtitle,
        authors: (row.book.contributions ?? []).map((c) => c.author?.name).filter((n): n is string => Boolean(n)),
        isbns: [...isbns],
        dateAdded: row.date_added,
      })
    }
    if (data.user_books.length < pageSize) break
  }
  return out
}
