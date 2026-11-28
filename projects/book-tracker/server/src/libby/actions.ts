/**
 * Borrow, hold, return and cancel, in two steps: plan, then confirm.
 *
 * planAction() only reads (your Libby account and the library catalog),
 * checks the action makes sense, and returns a plain-English summary plus a
 * signed plan. confirmAction() does exactly what that plan says and nothing
 * else, so Claude can show the summary, wait for a yes and then act, the
 * same way Courtside's plan_lineup_move / confirm_move work.
 *
 * Plans are stateless (fits Vercel functions): the plan is the action as
 * JSON, HMAC-signed with a key derived from BOOKS_MCP_API_KEY, and expires
 * after 15 minutes. A plan can't be edited without breaking the signature.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { ThunderMediaItem } from './client.js'
import type { BookFormat } from './formats.js'
import { itemFormat } from './matching.js'
import {
  formatOf, lendingDays, pickCard, titleOf,
  type Account, type LibbyCard, type LibbyHold, type LibbyLoan, type LibbySync,
} from './account.js'

export const ACTIONS = ['borrow', 'hold', 'return', 'cancel_hold'] as const
export type ActionKind = (typeof ACTIONS)[number]

export const PLAN_TTL_MS = 15 * 60 * 1000

export interface Plan {
  v: 1
  action: ActionKind
  library: string
  card_id: string
  title_id: string
  format: BookFormat
  /** Loan period, for borrow. */
  days?: number
  /** Borrow a Lucky Day copy (the only free copies are Lucky Day ones). */
  lucky_day?: boolean
  title: string
  author: string | null
  /** Expiry, ms since epoch. */
  exp: number
}

export interface ActionDeps {
  account: () => Account
  getMedia: (libraryKey: string, titleId: string) => Promise<ThunderMediaItem>
  planSecret: () => string
  now: () => number
}

export class PlanRefused extends Error {}

// ---- signing ---------------------------------------------------------------

function planKey(secret: string): Buffer {
  return createHmac('sha256', secret).update('book-tracker libby plan v1').digest()
}

export function signPlan(plan: Plan, secret: string): string {
  const payload = Buffer.from(JSON.stringify(plan)).toString('base64url')
  const sig = createHmac('sha256', planKey(secret)).update(payload).digest('base64url')
  return `${payload}.${sig}`
}

export function readPlan(token: string, secret: string, now: number): Plan {
  const [payload, sig] = token.split('.')
  if (!payload || !sig) throw new PlanRefused("That isn't a plan from plan_library_action.")
  const want = createHmac('sha256', planKey(secret)).update(payload).digest()
  const got = Buffer.from(sig, 'base64url')
  if (got.length !== want.length || !timingSafeEqual(got, want)) {
    throw new PlanRefused("That plan was changed or didn't come from this server. Make a new one with plan_library_action.")
  }
  const plan = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Plan
  if (plan.v !== 1 || !ACTIONS.includes(plan.action)) throw new PlanRefused('Unknown plan version or action.')
  if (now > plan.exp) throw new PlanRefused('That plan expired (plans last 15 minutes). Make a new one with plan_library_action.')
  return plan
}

// ---- planning --------------------------------------------------------------

const sameTitle = (titleId: string) => (t: { id: string }) => String(t.id) === String(titleId)

function describeTitle(p: Pick<Plan, 'format' | 'title' | 'author'>): string {
  return `the ${p.format} of "${p.title}"${p.author ? ` by ${p.author}` : ''}`
}

function libraryName(card: LibbyCard, fallback: string): string {
  return card.library?.name ?? card.cardName ?? fallback
}

function dueText(loan: Partial<LibbyLoan> | undefined): string {
  return loan?.expireDate ? `, due ${loan.expireDate.slice(0, 10)}` : ''
}

function atLimit(card: LibbyCard, kind: 'loan' | 'hold', current: number): string | null {
  const limit = card.limits?.[kind]
  const count = card.counts?.[kind] ?? current
  return limit !== undefined && count >= limit ? `You're at this card's ${kind} limit (${count} of ${limit}).` : null
}

function holdOdds(d: Record<string, unknown>): string {
  const parts = [
    d.holds != null ? `${d.holds} holds on ${d.copies ?? '?'} copies` : null,
    d.wait_days != null ? `about ${d.wait_days} days` : null,
  ].filter(Boolean)
  return parts.length ? ` (${parts.join(', ')})` : ''
}

export interface PlanResult {
  plan: string
  summary: string
  action: ActionKind
  title_id: string
  title: string
  author: string | null
  format: BookFormat
  library: string
  expires_at: string
  /** Facts that bear on the yes: copies, holds, wait, loan period, place in line. */
  details: Record<string, unknown>
}

export async function planAction(
  deps: ActionDeps,
  args: { action: ActionKind; titleId: string; libraryKey: string },
): Promise<PlanResult> {
  const { action, titleId, libraryKey } = args
  if (!/^\d{1,12}$/.test(titleId)) throw new PlanRefused('title_id must be the OverDrive title number (from title_id in check results, or the number in the title link).')
  const account = deps.account()
  const synced: LibbySync = await account.sync()
  const card = pickCard(synced.cards, libraryKey)
  const loans = synced.loans.filter((l) => l.cardId === card.cardId)
  const holds = synced.holds.filter((h) => h.cardId === card.cardId)
  const loan = loans.find(sameTitle(titleId))
  const hold = holds.find(sameTitle(titleId))
  const library = libraryName(card, libraryKey)

  let format: BookFormat
  let title: string
  let author: string | null
  const details: Record<string, unknown> = {}

  if (action === 'return' || action === 'cancel_hold') {
    const held = action === 'return' ? loan : hold
    if (!held) {
      throw new PlanRefused(action === 'return'
        ? `Title ${titleId} isn't on loan on your ${library} card. get_libby_account lists your loans.`
        : `There's no hold on title ${titleId} on your ${library} card. get_libby_account lists your holds.`)
    }
    const kind = formatOf(held)
    if (kind !== 'ebook' && kind !== 'audiobook') throw new PlanRefused(`Title ${titleId} is a ${kind}; only ebooks and audiobooks are handled here.`)
    format = kind
    title = titleOf(held)
    author = held.firstCreatorName ?? null
    if (action === 'return') details.due = loan?.expireDate ?? null
    else {
      details.place_in_line = hold?.holdListPosition ?? null
      details.wait_days = hold?.estimatedWaitDays ?? null
      details.ready_to_borrow = hold?.isAvailable ?? false
    }
  } else {
    const media = await deps.getMedia(libraryKey, titleId)
    const kind = itemFormat(media)
    if (kind === 'other') throw new PlanRefused(`Title ${titleId} isn't an ebook or audiobook.`)
    format = kind
    title = titleOf(media)
    author = media.firstCreatorName ?? media.creators?.[0]?.name ?? null
    if (media.isOwned === false) throw new PlanRefused(`${library} doesn't own title ${titleId}.`)
    if (loan) throw new PlanRefused(`You already have ${describeTitle({ format, title, author })} on loan${dueText(loan)}.`)
    const regular = Boolean(media.isAvailable) || (media.availableCopies ?? 0) > 0 || Boolean(hold?.isAvailable)
    // Same rule as the calibre plugin: Lucky Day only when no regular copy is free.
    const luckyDay = !regular && (media.luckyDayAvailableCopies ?? 0) > 0
    const available = regular || luckyDay
    details.copies = media.ownedCopies ?? null
    details.available_copies = media.availableCopies ?? null
    details.holds = media.holdsCount ?? null
    details.wait_days = media.estimatedWaitDays ?? null

    if (action === 'borrow') {
      if (!available) {
        throw new PlanRefused(`${describeTitle({ format, title, author })} isn't available now ` +
          `(${media.holdsCount ?? '?'} holds, about ${media.estimatedWaitDays ?? '?'} days). Plan a hold instead.`)
      }
      const limit = atLimit(card, 'loan', loans.length)
      if (limit) throw new PlanRefused(`${limit} Return something first.`)
      details.loan_days = lendingDays(card, format)
      details.from_your_hold = Boolean(hold)
      if (luckyDay) details.lucky_day = true
    } else {
      if (hold) throw new PlanRefused(`You already have a hold on ${describeTitle({ format, title, author })} (number ${hold.holdListPosition ?? '?'} in line).`)
      if (available) throw new PlanRefused(`${describeTitle({ format, title, author })} is available now, so there's nothing to wait for. Plan a borrow instead.`)
      const limit = atLimit(card, 'hold', holds.length)
      if (limit) throw new PlanRefused(`${limit} Cancel a hold first.`)
    }
  }

  const plan: Plan = {
    v: 1, action, library: libraryKey, card_id: card.cardId, title_id: titleId, format, title, author,
    ...(details.loan_days ? { days: details.loan_days as number } : {}),
    ...(details.lucky_day ? { lucky_day: true } : {}),
    exp: deps.now() + PLAN_TTL_MS,
  }
  const what = describeTitle(plan)
  const summary = {
    borrow: plan.lucky_day
      ? `Borrow a Lucky Day copy of ${what} from ${library}. Lucky Day loans skip the line but are short and can't be renewed.`
      : `Borrow ${what} from ${library} for ${plan.days} days.`,
    hold: `Place a hold on ${what} at ${library}${holdOdds(details)}.`,
    return: `Return ${what} to ${library} now${dueText(loan)}. You lose access right away.`,
    cancel_hold: `Cancel your hold on ${what} at ${library}` +
      `${details.place_in_line != null ? ` (you're number ${details.place_in_line} in line)` : ''}. You lose your place.`,
  }[action]

  return {
    plan: signPlan(plan, deps.planSecret()),
    summary,
    action, title_id: titleId, title, author, format, library,
    expires_at: new Date(plan.exp).toISOString(),
    details,
  }
}

// ---- confirming ------------------------------------------------------------

export interface ConfirmResult {
  done: true
  action: ActionKind
  summary: string
  title_id: string
  title: string
  format: BookFormat
  due?: string | null
  place_in_line?: number | null
}

export async function confirmAction(deps: ActionDeps, token: string): Promise<ConfirmResult> {
  const plan = readPlan(token, deps.planSecret(), deps.now())
  const account = deps.account()
  const what = describeTitle(plan)
  const base = { done: true as const, action: plan.action, title_id: plan.title_id, title: plan.title, format: plan.format }
  switch (plan.action) {
    case 'borrow': {
      const loan = await account.borrow(plan.card_id, plan.title_id, plan.format, plan.days ?? 21, plan.lucky_day ?? false)
      return { ...base, summary: `Borrowed ${what}${dueText(loan)}. It's in Libby now.`, due: loan.expireDate ?? null }
    }
    case 'hold': {
      const hold: Partial<LibbyHold> = await account.placeHold(plan.card_id, plan.title_id)
      const place = hold.holdListPosition ?? null
      return { ...base, summary: `Placed a hold on ${what}${place ? `. You're number ${place} in line` : ''}.`, place_in_line: place }
    }
    case 'return':
      await account.returnLoan(plan.card_id, plan.title_id)
      return { ...base, summary: `Returned ${what}.` }
    case 'cancel_hold':
      await account.cancelHold(plan.card_id, plan.title_id)
      return { ...base, summary: `Cancelled your hold on ${what}.` }
  }
}

/** Loans and holds, trimmed to what a person asks about. */
export function accountSummary(synced: LibbySync, card: LibbyCard, libraryKey: string) {
  const mine = <T extends { cardId: string }>(xs: T[]) => xs.filter((x) => x.cardId === card.cardId)
  return {
    library: libraryName(card, libraryKey),
    loans: mine(synced.loans).map((l) => ({
      title: titleOf(l), author: l.firstCreatorName ?? null, format: formatOf(l), title_id: String(l.id),
      checked_out: l.checkoutDate ?? null, due: l.expireDate ?? null,
    })),
    holds: mine(synced.holds).map((h) => ({
      title: titleOf(h), author: h.firstCreatorName ?? null, format: formatOf(h), title_id: String(h.id),
      ready_to_borrow: h.isAvailable ?? false, place_in_line: h.holdListPosition ?? null,
      wait_days: h.estimatedWaitDays ?? null, placed: h.placedDate ?? null,
    })),
    limits: card.limits ?? null,
    other_cards: synced.cards.filter((c) => c.cardId !== card.cardId).map((c) => libraryName(c, c.cardId)),
  }
}

