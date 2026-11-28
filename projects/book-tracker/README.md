# Book Tracker

A personal reading tracker (replacing StoryGraph for me) with a built-in
checker for library availability via Libby/OverDrive, filtered by format
(audiobook vs. ebook).

This is a local-only app: a small Express + SQLite API and a React frontend,
meant to run on your own machine. The full app (`server/src`, the one with
persistent tracking data and a stored Libby account link) is **not** meant
to be deployed publicly. There's also a separate, stateless POC
(`server/api` + `server/public`) meant only for quick validation from a
browser without a local dev setup -- see "Vercel POC" below.

## Architecture

- **Hardcover's GraphQL API is a metadata source only.** Search results and
  book/edition data are pulled on demand and upserted into a local SQLite
  database (`server/data/book-tracker.db`). Nothing about the app's own
  status/rating/review data depends on Hardcover's schema -- that's tracked
  in a separate `user_books` table designed from scratch, so it can grow
  custom tags or rating dimensions later without fighting Hardcover's beta
  API.
- **Libby/OverDrive has no public developer API for individual accounts.**
  This talks to the same undocumented endpoints the Libby app itself uses
  (`sentry-read.svc.overdrive.com` for account linking,
  `thunder.api.overdrive.com` for the public, unauthenticated catalog/
  availability lookup), the way community tools like
  [odmpy](https://github.com/ping/odmpy) and
  [libby-calibre-plugin](https://github.com/ping/libby-calibre-plugin) do.
  It only ever reads availability data -- no downloads, no DRM.
- **Sync is on-demand**, triggered by search and by an explicit "resync"
  action on a book's detail page. There's no scheduled job; for personal
  scale, pulling fresh data when you look at a book is enough. (A cron/
  scheduled sync could be added later by calling the same
  `hardcover/sync.ts` functions from a script.)

See `server/src/db/schema.sql` for the full local schema (books, authors,
editions, user_books, libraries, availability_checks).

## Setup

### 1. Install

```bash
cd projects/book-tracker
npm install
```

### 2. Configure the server

```bash
cd server
cp .env.example .env
```

- `HARDCOVER_API_TOKEN` -- from your Hardcover account settings page
  (Settings -> API). Paste it exactly as given; a `Bearer ` prefix is added
  automatically if it's missing.
- `LIBBY_TOKEN_ENC_KEY` -- a random 32-byte hex key used to encrypt your
  linked Libby identity token at rest:
  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```

### 3. Run

```bash
cd projects/book-tracker
npm run dev
```

This starts the API on `http://localhost:4310` and the frontend on
`http://localhost:5173` (proxying `/api` to the server). Open the frontend
URL.

### 4. Link a library (Libby)

In the Libby app: **Settings -> Copy to another device** (or "Manage
devices" on some versions) to get an 8-digit code. Paste it into this app's
Settings page. This clones your Libby device identity -- no password is
needed here, and it inherits whatever library cards are already linked in
your Libby account.

## MCP connector: your TBR at the library

`server/api/mcp.ts` puts the tracker behind MCP so Claude can answer "what on
my to-read list can I borrow right now?" It is the same shape as Courtside's
`/mcp`: stateless Streamable HTTP, one JSON-RPC message per POST, no
sessions, hand-rolled (no SDK) in `server/src/mcp/server.ts`. It deploys
with the Vercel POC below, as `POST /api/mcp`.

It reads your Hardcover Want to Read shelf and OverDrive's public catalog,
at every library you have a card for (`LIBRARY_KEYS`). As deployed it is
read-only. The Libby account tools below (loans, holds, borrow) are off
unless the server sets `LIBBY_ACCOUNT_TOOLS=on`; see "Borrow and hold".
Nothing ever writes to Hardcover.

| Tool | |
|---|---|
| `check_want_to_read` | Reads your Want to Read shelf (newest first) and checks each book as an ebook and audiobook at each of your libraries. Returns `available_now`, `short_wait` (soonest first), `long_wait`, `not_owned` and `errors`, each book with the library, copies, holds, OverDrive's wait estimate and a link to the title page. `offset`/`limit` page through big shelves. |
| `check_book` | One title (plus author and/or ISBN) at your libraries. |
| `get_want_to_read` | Just the shelf, no library lookups. |
| `get_libby_account` (off by default) | Your loans (with due dates) and holds (place in line, wait, ready to borrow), each with its `title_id`. |
| `plan_library_action` (off by default) | `borrow`, `hold`, `return` or `cancel_hold` one title. Checks it against your account and the library's copy, changes nothing, and returns a summary plus a signed plan. |
| `confirm_library_action` (off by default) | Carries out exactly one plan. The only tool that changes anything. |

`check_want_to_read` and `check_book` take `libraries` (a list of OverDrive
library keys; default `LIBRARY_KEYS`) or `library` (one), `formats`
(`ebook`, `audiobook`), `short_wait_days` (default 21) and `languages`
(default `["en"]`).

**Several libraries.** Set `LIBRARY_KEYS` to your libraries in the order you
prefer them, e.g. `dclibrary,nypl,lapl`. Each format is looked up library by
library: the first that can lend it now wins, else the one with the shortest
wait. Each format's result says which `library` it's for, and
`other_libraries` lists the others that own it. Libraries after one that has
it now aren't asked. A library that can't be reached when a check starts (a
wrong key, say) is listed in `libraries_skipped` once instead of failing
every book. With more than one library a `check_want_to_read` page defaults
to 30 books, to stay inside the function's time limit. The key is the one in
your library's Libby address (`libbyapp.com/library/<key>`) or OverDrive
site; it isn't always the overdrive.com subdomain.

**Matching** (`server/src/libby/matching.ts`). OverDrive's search is fuzzy:
"project hail mary weir" as an audiobook at DCPL returns the Spanish
*Proyecto Hail Mary* and an unrelated thriller, because DCPL doesn't own the
English audiobook. The old matcher took the first hit and called it
available. Now a record counts only if one of its ISBNs matches the book's
Hardcover editions, or its title, author surname and language all match;
otherwise the book is `not_owned` and the near-misses are listed under
`not_matched` with the reason. The local app's availability route uses the
same matcher. "Available" goes by OverDrive's `isAvailable` (or a Lucky Day
copy), not `estimatedWaitDays`, which OverDrive fills in even for titles on
the shelf. Subtitles are ignored unless both sides have a specific one and
they disagree, so *Abarat: Absolute Midnight* no longer matches *Abarat:
The First Book of Hours*.

### Borrow and hold

**Off by default.** These tools use Libby's private API, and OverDrive's
notice on that API says third-party apps using it break its terms. They are
not listed or callable unless the server sets `LIBBY_ACCOUNT_TOOLS=on` (and
`LIBBY_IDENTITY_TOKEN`). The rest of this section describes them as built.

Same two steps as Courtside's lineup moves. `plan_library_action` takes an
action and the format's `title_id` (each format in `check_want_to_read` and
`check_book` results carries one; the audiobook and ebook are different
titles), or the title's overdrive.com link. It refuses what would fail:
borrowing with no free copy (it says to plan a hold), holding a title that's
free now, a second hold, a return or cancel for something you don't have,
or going over the card's loan or hold limit. Otherwise it returns a summary
like *Borrow the audiobook of "Magic for Liars" by Sarah Gailey from DC
Public Library for 21 days.* and a plan string. Claude shows the summary,
and only after a yes calls `confirm_library_action` with the plan.

Plans are stateless: the action as JSON, HMAC-signed with a key derived
from `BOOKS_MCP_API_KEY`, good for 15 minutes. An edited, foreign or
expired plan is refused before anything is sent to Libby.

The loan period is the card's preferred one for that kind of title, else
its longest. When the only free copies are Lucky Day copies, the borrow is
a Lucky Day loan and the summary says so (short, no renewals). Renewals
aren't supported.

Calls (`server/src/libby/account.ts`), as made by
[libby-calibre-plugin](https://github.com/ping/libby-calibre-plugin) and
[odmpy](https://github.com/ping/odmpy), all on
`sentry-read.svc.overdrive.com`: `GET /chip/sync`, `POST`/`DELETE
/card/{cardId}/loan/{titleId}` (borrow/return) and `POST`/`DELETE
/card/{cardId}/hold/{titleId}` (hold/cancel).

**Link Libby, once.** On your own computer, from `server/`:

```powershell
py scripts\libby_setup.py
```

It makes a new Libby device for the connector, shows an 8-digit code, and
waits while you enter it on your phone in Libby under Menu > Copy To Another
Device. Then it lists your linked cards and prints a token (and on Windows
puts it on the clipboard). Set that as `LIBBY_IDENTITY_TOKEN` in the Vercel
project and redeploy. Older Libby versions show the code on the phone
instead; then run it with `--enter-code` and type the code in. To test a
token later: set `LIBBY_IDENTITY_TOKEN` in your shell and run
`py scripts\libby_setup.py --check`. The script uses only Python's
standard library and saves nothing.

Risks to know about:

- The token is a working sign-in to your Libby account. Anyone who has it
  can borrow, return and place holds on your cards. It lives only in
  Vercel's environment; don't put it in the repo or the connector URL.
- This is Libby's unofficial API. OverDrive can change it or refuse it, and
  using it is at your own risk.
- One community client reports that since late 2024 a copied-device sign-in
  may not be allowed to do everything. If `get_libby_account` works but a
  borrow comes back HTTP 403, that's likely why, and the fix is in Libby's
  API, not this code.
- If every Libby call starts failing with HTTP 401, the sign-in was dropped:
  run the setup script again and replace the token.

### Deploy and connect

1. **Hardcover token.** On hardcover.app, Settings -> Hardcover API -> New
   API Key. Give it only `read:me:content`, `read:library` and
   `read:catalog` (it then can't change your account), and an expiration
   you'll remember to renew.
2. **Vercel project.** Root Directory `projects/book-tracker/server`
   (see "Vercel POC" below). Environment variables:
   - `HARDCOVER_API_TOKEN`: the token from step 1.
   - `BOOKS_MCP_API_KEY`: a long random string (command in
     `server/.env.example`). Without it the endpoint refuses everything.
   - `LIBRARY_KEYS` (optional): your libraries, comma-separated, in the
     order you prefer them, e.g. `dclibrary,nypl,lapl`. Without it,
     `LIBRARY_KEY` (one library), else `dclibrary`.
   - `LIBBY_ACCOUNT_TOOLS` and `LIBBY_IDENTITY_TOKEN` (optional, off): see
     "Borrow and hold" above.
3. **Connect Claude.** Add a custom connector with URL
   `https://<deployment>/api/mcp` and the header
   `Authorization: Bearer <BOOKS_MCP_API_KEY>`. If the connector form only
   takes a URL, use `https://<deployment>/api/mcp?key=<BOOKS_MCP_API_KEY>`;
   that works, but the key then sits in the URL (and Vercel's request
   logs), so prefer the header.

Check it with curl before connecting:

```bash
curl -s https://<deployment>/api/mcp \
  -H "Authorization: Bearer $BOOKS_MCP_API_KEY" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"check_book","arguments":{"title":"Project Hail Mary","author":"Andy Weir"}}}'
```

### Limits

- **Hardcover:** each call to `check_want_to_read` costs one request for
  your user id plus one per 100 shelf books, against 60 a minute and 5,000
  a day on the free plan. Tokens expire on the date you set.
- **OverDrive:** one or two searches per book per format per library,
  four at a time with one library and six with several. A 100-book shelf at
  one library is roughly 200 to 400 searches and should finish within the
  function's 120-second limit (`server/vercel.json`). Each extra library can
  add as many again for books the earlier ones can't lend now, which is why
  pages default to 30 books with several libraries; page with
  `offset`/`limit` if a call runs out of time. The endpoint is unofficial and can change
  without notice; failures land in `errors` rather than being reported as
  not owned.

### Tests

```bash
cd server && npm test
```

Offline, against hand-written OverDrive and Hardcover responses shaped
like live ones (`server/test/fixtures.ts`).

## Vercel POC

A stateless variant lives at `server/api` (+ a plain-HTML test page at
`server/public/index.html`) for quick validation from a phone/browser
without a local dev setup -- no database, nothing persists between
requests. It exercises the exact same `server/src/hardcover` and
`server/src/libby` modules the real app uses, just without the sqlite
sync/storage layer.

**Deploy it as its own Vercel project** (same pattern as
`projects/spotify-shared-taste`):

1. In Vercel: **Add New -> Project**, pick this repo.
2. **Root Directory**: `projects/book-tracker/server`. Framework preset:
   Other (it's picked up via `server/vercel.json`).
3. **Environment Variables**: add `HARDCOVER_API_TOKEN`. Nothing else is
   required -- the availability/link endpoints don't need any secrets
   (the OverDrive Thunder catalog API is public, and the Libby link
   endpoint doesn't store the identity token it gets back).
4. Deploy, then open the deployed URL. Three sections: search (Hardcover),
   availability check (Libby, takes a library key directly -- no account
   needed), and an optional account-link tester.

Since nothing is stored, this deployment is safe to leave public or tear
down whenever -- there's no database to leak and no long-lived credential
sitting on the server. Two things worth knowing before using it:

- It has no auth and no rate limiting of its own -- anyone with the URL
  can trigger Hardcover searches (against your token's 60 req/min limit)
  or attempt the Libby link flow. Fine for a short-lived personal check,
  not something to leave linked from anywhere public long-term.
- The availability endpoint takes a `libraryKey` directly (e.g. `dclibrary`
  for DC Public Library, confirmed against DCPL's Libby page and a live
  catalog search in Nov 2026, and pre-filled in the test page).
- `api/mcp.ts` is the only endpoint with a key. If you keep this project
  deployed for the MCP connector, the other POC endpoints stay open too
  (anyone with the URL can run Hardcover searches on your token), so add
  the same key check to them or delete them before leaving it up.

## Caveats

- Hardcover's API is explicitly beta; GraphQL field names in
  `server/src/hardcover/queries.ts` are pinned to what's documented in
  [hardcoverapp/hardcover-docs](https://github.com/hardcoverapp/hardcover-docs)
  as of this writing and may need updates if their schema shifts.
- The Libby/OverDrive client is reverse-engineered and unofficial. The
  account-linking flow (`chip`, `chip/clone/code`, `chip/sync`) and the
  loan and hold calls are cross-checked against multiple open-source
  reference clients, but none of the account calls has been run against a
  real account from this code yet. The
  catalog **search** endpoint (`libraries/{key}/media?query=...`) is the
  least-verified part -- its query parameters aren't documented anywhere
  public, so treat `server/src/libby/client.ts`'s `searchMedia()` as the
  first place to fix if availability checks stop finding matches. The
  availability endpoint itself is confirmed against
  [odmpy](https://github.com/ping/odmpy)'s implementation.
- If your library's OverDrive "key" (the slug used in the URL/API path)
  doesn't come through the sync payload the way `syncLibraries()` expects,
  linking will throw a clear error naming the card -- that's the field to
  adjust in `server/src/libby/client.ts`.

## Project layout

```
book-tracker/
├── server/                  # Express + better-sqlite3 API
│   ├── scripts/             # libby_setup.py: link the connector to Libby, once
│   └── src/
│       ├── db/              # schema.sql, connection, query helpers
│       ├── hardcover/       # GraphQL client + local sync
│       ├── libby/           # unofficial OverDrive client, matching, availability,
│       │                    #   account.ts (loans/holds) and actions.ts (plan -> confirm)
│       ├── mcp/             # MCP tools + JSON-RPC (served by api/mcp.ts)
│       ├── tbr/             # check a whole to-read list and group it
│       ├── routes/          # REST endpoints
│       └── lib/crypto.ts    # at-rest encryption for the Libby token
└── web/                     # React + Vite frontend
    └── src/
        ├── pages/           # Library, Search, BookDetail, Settings
        └── api.ts           # typed fetch wrapper around the API
```
