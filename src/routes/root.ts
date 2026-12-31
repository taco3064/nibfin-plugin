/**
 * Sends someone who opens the bare host to the settings page, permanently. The relative target keeps them on the
 * same host, and the request is not read, so nothing of it is carried over.
 */
export function root(): Response {
  return new Response(null, { status: 301, headers: { Location: '/settings' } });
}
