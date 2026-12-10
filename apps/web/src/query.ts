import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { isUnauthenticated } from './api';

export const ME_KEY = ['me'] as const;

/**
 * Query client for the dashboard. Any `401` (session expired, logged out elsewhere, user
 * disabled) drops the cached user, which brings back the login screen; nothing is retried.
 */
export function createQueryClient(): QueryClient {
  const qc: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (err, query) => {
        if (isUnauthenticated(err) && query.queryKey[0] !== ME_KEY[0])
          qc.setQueryData(ME_KEY, null);
      },
    }),
    mutationCache: new MutationCache({
      onError: (err) => {
        if (isUnauthenticated(err)) qc.setQueryData(ME_KEY, null);
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        retry: (count, err) => !isUnauthenticated(err) && count < 2,
        refetchOnWindowFocus: true,
      },
    },
  });
  return qc;
}
