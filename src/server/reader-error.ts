export class ReaderError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 502 | 503,
    message: string,
  ) {
    super(message)
  }
}
