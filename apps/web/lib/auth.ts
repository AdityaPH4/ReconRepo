/**
 * Client-side half of Google sign-in.
 *
 * The API owns the entire OAuth exchange (`apps/api/src/routes/auth.ts`) and
 * hands back its own short-lived bearer token via a redirect to
 * `/auth/callback` — this module just stores that token and attaches it to
 * every API call. `localStorage` rather than a cookie: this API and this web
 * app are different origins (and, per this app's LAN-access setup, sometimes
 * different hosts), where cross-site cookies are their own source of pain.
 */

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
// The OAuth round trip runs on a separate, non-VPC Lambda from the main API
// (the main one needs VPC access for RDS, which cuts off its route to
// Google's own servers) — falls back to API_BASE for local dev, where one
// process serves everything.
const AUTH_BASE = process.env.NEXT_PUBLIC_AUTH_URL ?? API_BASE;
const STORAGE_KEY = 'toit_auth_token';

export function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage.getItem(STORAGE_KEY);
}

export function setToken(token: string): void {
  window.localStorage.setItem(STORAGE_KEY, token);
}

export function clearToken(): void {
  window.localStorage.removeItem(STORAGE_KEY);
}

/** Spread into a `fetch` call's `headers` — a no-op object when signed out, so callers don't need to branch. */
/** An admin's "View as" pick (an outlet code), kept per browser; the API ignores it for anyone but an admin. */
const VIEW_AS_KEY = 'toit-view-as';
export function getViewAs(): string | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage.getItem(VIEW_AS_KEY);
  } catch {
    return null;
  }
}
export function setViewAs(outlet: string | null): void {
  try {
    if (outlet) window.localStorage.setItem(VIEW_AS_KEY, outlet);
    else window.localStorage.removeItem(VIEW_AS_KEY);
  } catch {
    /* storage blocked: the pick just doesn't stick */
  }
}

export function authHeaders(): Record<string, string> {
  const token = getToken();
  const viewAs = getViewAs();
  return { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(viewAs ? { 'X-View-As': viewAs } : {}) };
}

/** Redirects the browser into the Google sign-in round trip. `returnTo` is where the app lands after a successful sign-in. */
export function login(returnTo: string = '/'): void {
  const params = new URLSearchParams({ redirect: returnTo });
  window.location.href = `${AUTH_BASE}/auth/google/login?${params}`;
}

export function logout(): void {
  clearToken();
  window.location.href = '/';
}
