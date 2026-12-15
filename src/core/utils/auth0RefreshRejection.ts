/**
 * Did Auth0 refuse a refresh_token grant for good (only a sign-in fixes it)?
 *
 * 401/403 and `invalid_grant` are the standard refusals. Our post-login action
 * also refuses a refresh whose Papr session was ended (`access_denied` /
 * `session_ended`), and Auth0 returns that as HTTP 500.
 *
 * Only that exact pair counts. The action denies with other reasons when
 * something is temporarily broken (Parse unreachable, a session it could not
 * create), and a real 5xx or network failure is temporary too: none of those
 * may tell the person to sign in again or throw away their refresh token.
 */
export function isAuth0RefreshRejection(
  status: number,
  body: { error?: string; error_description?: string } | null | undefined,
): boolean {
  if (status === 401 || status === 403) return true;
  if (body?.error === "invalid_grant") return true;
  return body?.error === "access_denied" && body?.error_description === "session_ended";
}
