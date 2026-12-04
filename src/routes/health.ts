/** Answers a liveness check with fixed content that reveals nothing about the deployment. */
export function health(): Response {
  return new Response('ok');
}
