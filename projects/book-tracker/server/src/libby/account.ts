/**
 * Your Libby account: loans and holds, and borrowing, returning, placing
 * and cancelling them.
 *
 * Same unofficial endpoints the Libby app uses, as called by the community
 * clients ping/libby-calibre-plugin (calibre-plugin/libby/client.py) and
 * ping/odmpy (odmpy/libby.py). All on sentry-read.svc.overdrive.com, with
 * the identity token from a one-time "Copy to another device" link
 * (scripts/libby_setup.py):
 *
 *   GET    /chip/sync                       cards, loans and holds
 *   POST   /card/{cardId}/loan/{titleId}    borrow  {period, units: "days", lucky_day, title_format}
 *   DELETE /card/{cardId}/loan/{titleId}    return
 *   POST   /card/{cardId}/hold/{titleId}    hold    {days_to_suspend: 0, email_address: ""}
 *   DELETE /card/{cardId}/hold/{titleId}    cancel a hold
 *
 * The loan period follows the calibre plugin: the card's preferred lending
 * period for that kind of title, else the longest one it offers. Like the
 * plugin, a borrow is a Lucky Day loan (lucky_day: 1) when the only free
 * copies are Lucky Day copies.
 *
 * Nothing here decides whether to act. mcp/server.ts only calls the write
 * functions from confirm_library_action, with a plan the user said yes to.
 */
import { LibbyError, sentryFetch } from './client.js'
import type { BookFormat } from './formats.js'

export interface LibbyCard {
  cardId: string
  cardName?: string
  library?: { websiteId?: number; name?: string; preferredKey?: string; advantageKey?: string }
  /** e.g. { book: { preference: [14, "days"], options: [[7, "days"], [14, "days"], [21, "days"]] } } */
  lendingPeriods?: Record<string, { preference?: [number, string]; options?: [number, string][] }>
  limits?: { loan?: number; hold?: number }
  counts?: { loan?: number; hold?: number }
}

interface LibbyTitleRef {
  id: string
  cardId: string
  title?: string
  subtitle?: string
  firstCreatorName?: string
  type?: { id: string; name?: string }
}

export interface LibbyLoan extends LibbyTitleRef {
  checkoutDate?: string
  expireDate?: string
}

export interface LibbyHold extends LibbyTitleRef {
  placedDate?: string
  holdListPosition?: number
  estimatedWaitDays?: number
  isAvailable?: boolean
  ownedCopies?: number
  holdsCount?: number
}

export interface LibbySync {
  cards: LibbyCard[]
  loans: LibbyLoan[]
  holds: LibbyHold[]
}

export interface Account {
  sync(): Promise<LibbySync>
  borrow(cardId: string, titleId: string, format: BookFormat, days: number, luckyDay?: boolean): Promise<Partial<LibbyLoan>>
  returnLoan(cardId: string, titleId: string): Promise<void>
  placeHold(cardId: string, titleId: string): Promise<Partial<LibbyHold>>
  cancelHold(cardId: string, titleId: string): Promise<void>
}

export const SETUP_HINT = 'Run scripts/libby_setup.py once and set LIBBY_IDENTITY_TOKEN on the server (see the README).'

/** A refused token gets a message that says how to fix it. */
async function authed<T>(token: string, path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  try {
    return await sentryFetch<T>(path, { ...opts, token })
  } catch (err) {
    if (err instanceof LibbyError && err.status === 401) {
      throw new LibbyError(`Libby refused the saved sign-in (HTTP 401). It may have been signed out. ${SETUP_HINT}`, err.status, err.details)
    }
    if (err instanceof LibbyError && err.status === 403) {
      throw new LibbyError(
        'Libby refused this request (HTTP 403). If loans and holds still list but this action is refused, Libby may ' +
          'not allow it for a copied-device sign-in; see "Borrow and hold" in the README.',
        err.status, err.details)
    }
    throw err
  }
}

const id = (v: string) => encodeURIComponent(v)

export function libbyAccount(token: string): Account {
  return {
    async sync() {
      const data = await authed<Partial<LibbySync>>(token, '/chip/sync')
      return { cards: data.cards ?? [], loans: data.loans ?? [], holds: data.holds ?? [] }
    },
    async borrow(cardId, titleId, format, days, luckyDay = false) {
      if (!Number.isInteger(days) || days <= 0) throw new LibbyError(`Loan period can't be ${days} days`)
      return authed(token, `/card/${id(cardId)}/loan/${id(titleId)}`, {
        method: 'POST',
        body: { period: days, units: 'days', lucky_day: luckyDay ? 1 : null, title_format: format },
      })
    },
    async returnLoan(cardId, titleId) {
      await authed(token, `/card/${id(cardId)}/loan/${id(titleId)}`, { method: 'DELETE' })
    },
    async placeHold(cardId, titleId) {
      return authed(token, `/card/${id(cardId)}/hold/${id(titleId)}`, {
        method: 'POST',
        body: { days_to_suspend: 0, email_address: '' },
      })
    },
    async cancelHold(cardId, titleId) {
      await authed(token, `/card/${id(cardId)}/hold/${id(titleId)}`, { method: 'DELETE' })
    },
  }
}

export function cardLibraryKey(card: LibbyCard): string | null {
  const lib = card.library ?? {}
  return lib.preferredKey ?? lib.advantageKey ?? (lib.websiteId ? String(lib.websiteId) : null)
}

/** The card for `libraryKey`; with one card on the account, that card. */
export function pickCard(cards: LibbyCard[], libraryKey: string): LibbyCard {
  const want = libraryKey.toLowerCase()
  const match = cards.find((c) => {
    const lib = c.library ?? {}
    return [lib.preferredKey, lib.advantageKey].some((k) => k?.toLowerCase() === want)
  })
  if (match) return match
  if (cards.length === 1 && cards[0]) return cards[0]
  if (cards.length === 0) throw new LibbyError('No library card is linked to this Libby account.')
  const keys = cards.map((c) => cardLibraryKey(c) ?? c.cardId).join(', ')
  throw new LibbyError(`No linked card for library "${libraryKey}". Linked libraries: ${keys}`)
}

/** Days to borrow for: the card's preference for this kind of title, else its longest option, else 21. */
export function lendingDays(card: LibbyCard, format: BookFormat): number {
  const period = card.lendingPeriods?.[format === 'ebook' ? 'book' : format] ?? {}
  const preferred = period.preference?.[0]
  if (preferred && preferred > 0) return preferred
  const longest = period.options?.length ? Math.max(...period.options.map((o) => o[0])) : 0
  return longest > 0 ? longest : 21
}

export function titleOf(t: { title?: string; subtitle?: string }): string {
  return t.subtitle ? `${t.title ?? ''}: ${t.subtitle}` : (t.title ?? '')
}

export function formatOf(t: { type?: { id: string } }): string {
  return t.type?.id ?? 'unknown'
}
