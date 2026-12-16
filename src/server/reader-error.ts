export class ReaderError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409 | 410 | 413 | 415 | 422 | 429 | 502 | 503,
    message: string,
    /** A name the page can act on, such as asking the owner's permission, sent beside the message. */
    public readonly code?: string,
  ) {
    super(message)
  }
}
