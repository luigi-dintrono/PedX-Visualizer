import useSWR, { type SWRConfiguration } from 'swr';

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function fetchApi<T>(path: string): Promise<T> {
  const response = await fetch(path);
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) throw new ApiError(result?.error || 'Data unavailable', response.status);
  return result.data;
}

// Read one of this app's endpoints; a null path requests nothing. The result always belongs
// to the current path. A path seen before shows its last result while it is checked again.
export function useApi<T>(path: string | null, options?: SWRConfiguration<T, ApiError>) {
  return useSWR<T, ApiError>(path, fetchApi, {
    revalidateOnFocus: false,
    // A 4xx answer stays the same. A 503 can be the database waking up.
    shouldRetryOnError: error => !(error instanceof ApiError) || error.status >= 500,
    errorRetryCount: 3,
    errorRetryInterval: 2000,
    ...options,
  });
}
