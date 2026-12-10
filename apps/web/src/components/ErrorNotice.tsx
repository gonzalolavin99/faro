import { ApiError } from '../api';

export const errorMessage = (err: unknown): string =>
  err instanceof ApiError ? err.message : 'Something went wrong. Try again.';

export function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="notice notice-error" role="alert">
      <p>{errorMessage(error)}</p>
      {onRetry && (
        <button type="button" className="button" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}
