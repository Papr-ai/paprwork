/**
 * Did Auth0 refuse a refresh_token grant for good (only a sign-in fixes it)?
 *
 * 401/403 and `invalid_grant` are the standard refusals. Our post-login action
 * also refuses a refresh whose Papr session was ended (`access_denied` /
 * `session_ended`), and Auth0 returns that as HTTP 500. Key off the error body,
 * not just the status: a real 5xx or network failure is temporary and must not
 * tell the person to sign in again.
 */
export function isAuth0RefreshRejection(
  status: number,
  body: { error?: string; error_description?: string } | null | undefined,
): boolean {
  if (status === 401 || status === 403) return true;
  const error = body?.error;
  if (error === "invalid_grant" || error === "access_denied") return true;
  return body?.error_description === "session_ended";
}
