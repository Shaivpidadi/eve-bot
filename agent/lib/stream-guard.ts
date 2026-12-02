import type { Access } from "./access";
import { stillGranted } from "./service-tokens";

/** How often a stream opened with an API token rechecks it, idle or not. */
export const RECHECK_MS = 30_000;

/**
 * Ends a long request (a room stream) when the API token that opened it
 * expires, or its client is disabled or loses the scope. Rechecked every
 * `RECHECK_MS` and once at expiry. Console callers have no token: nothing to
 * watch. Returns a function that stops watching.
 */
export function guardStream(access: Access, onLost: () => void, now: () => number = Date.now): () => void {
  const token = access.token;
  if (token === undefined) return () => {};
  let done = false;
  const lose = () => {
    if (done) return;
    stop();
    onLost();
  };
  const check = async () => {
    if (done) return;
    if (!(await stillGranted(token, now()))) lose();
  };
  const timer = setInterval(() => void check(), RECHECK_MS);
  const expiry = setTimeout(lose, Math.max(0, token.expiresAt - now()));
  function stop() {
    done = true;
    clearInterval(timer);
    clearTimeout(expiry);
  }
  return stop;
}
