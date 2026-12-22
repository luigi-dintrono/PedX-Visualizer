import { NextResponse } from 'next/server';

// Releases update several related resources together. A URL-only CDN cache could mix
// a new status/denominator with an old ranking, so responses stay fresh until a cache
// keyed by dataset_release_id is explicitly introduced.
export const READ_CACHE_HEADERS = { 'Cache-Control': 'no-store' } as const;

// A problem the caller can correct. Its message is safe to show.
export class RequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

// Anything else is an outage on our side: log it and answer with a generic message.
export function errorResponse(error: unknown, unavailable: string) {
  if (error instanceof RequestError) return NextResponse.json({ success: false, error: error.message }, { status: error.status });
  console.error(unavailable, error);
  return NextResponse.json({ success: false, error: unavailable }, { status: 503 });
}
