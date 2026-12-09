/**
 * CORS helpers for the ratings API.
 *
 * The widget is embedded in iframes on other sites and can also be opened
 * directly, so no origin list is maintained; only the person id header is
 * allowed, and no cookies or credentials are used.
 *
 * `X-Device-ID` and `X-Rater-ID` stay on the list: the old pages sent them, and
 * a browser that still has one of those pages open must keep working.
 */

const ALLOWED_HEADERS = 'Content-Type, X-Person-ID, X-Device-ID, X-Rater-ID';

export function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Max-Age': '86400'
  };
}

export function json(
  data: unknown,
  status: number,
  extra: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(), ...extra }
  });
}

export function preflight(): Response {
  return new Response(null, { status: 204, headers: corsHeaders() });
}
