// Field selections here are deliberately conservative -- only fields
// verified against https://github.com/hardcoverapp/hardcover-docs. The API
// is beta and schema fields can shift; if a query starts failing, that repo
// (content/api/GraphQL/Schemas/*.mdx) is the place to re-check field names.

export const SEARCH_BOOKS_QUERY = /* GraphQL */ `
  query SearchBooks($query: String!, $perPage: Int!, $page: Int!) {
    search(query: $query, query_type: "Book", per_page: $perPage, page: $page) {
      ids
    }
  }
`

const BOOK_FIELDS = /* GraphQL */ `
  id
  title
  subtitle
  description
  release_date
  pages
  compilation
  image {
    url
  }
  contributions {
    author {
      id
      name
    }
  }
  editions {
    id
    edition_format
    reading_format_id
    isbn_10
    isbn_13
    asin
    audio_seconds
    release_date
    publisher {
      name
    }
    contributions {
      author {
        name
      }
    }
  }
`

export const BOOKS_BY_IDS_QUERY = /* GraphQL */ `
  query BooksByIds($ids: [Int!]!) {
    books(where: { id: { _in: $ids } }) {
      ${BOOK_FIELDS}
    }
  }
`

export const BOOK_BY_ID_QUERY = /* GraphQL */ `
  query BookById($id: Int!) {
    books_by_pk(id: $id) {
      ${BOOK_FIELDS}
    }
  }
`

// The signed-in user's id. `me` comes back as a one-element list.
// Needs token scope read:me:content.
export const ME_QUERY = /* GraphQL */ `
  query Me {
    me {
      id
      username
    }
  }
`

// One page of the user's library in one status (1 = Want to Read; see
// https://docs.hardcover.app/api/graphql/schemas/userbooks). Needs token
// scope read:library (read:library:public only sees public entries).
// One top-level field, so one request against the rate limit per page.
export const USER_BOOKS_BY_STATUS_QUERY = /* GraphQL */ `
  query UserBooksByStatus($userId: Int!, $statusId: Int!, $limit: Int!, $offset: Int!) {
    user_books(
      where: { user_id: { _eq: $userId }, status_id: { _eq: $statusId } }
      order_by: { date_added: desc }
      limit: $limit
      offset: $offset
    ) {
      id
      date_added
      book {
        id
        title
        subtitle
        contributions {
          author {
            name
          }
        }
        # Popular books have hundreds of editions; the most-read few carry
        # the ISBNs a library is likely to own.
        editions(order_by: { users_count: desc }, limit: 25) {
          isbn_10
          isbn_13
        }
      }
    }
  }
`
