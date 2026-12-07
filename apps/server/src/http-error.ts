/** An error with an HTTP status and a stable machine-readable code (`{ error: { code, message } }`). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const unauthorized = (): ApiError =>
  new ApiError(401, 'unauthorized', 'Authentication required');
export const forbidden = (): ApiError =>
  new ApiError(403, 'forbidden', 'You do not have permission to do this');
/** Also used when the caller may not know the resource exists: never leak existence. */
export const notFound = (what = 'Resource'): ApiError =>
  new ApiError(404, 'not_found', `${what} not found`);
