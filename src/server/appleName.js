import { AsyncLocalStorage } from 'node:async_hooks';
import NextAuthModule from 'next-auth';

// CommonJS under raw Node; see the same unwrap in nextauth.js.
const NextAuth = NextAuthModule.default ?? NextAuthModule;

// Sign in with Apple gives a person's name ONCE: on the first time they ever
// sign in to the app, as a separate `user` form field beside the code
// ({"name":{"firstName","lastName"},"email"}). It is never in the id token,
// and NextAuth reads only the id token, so every Apple account used to be made
// with no name (found on Let's Do It, 2026-11-29). The handler below reads that
// field and holds it for the length of the request; `events.signIn`
// (nextauth.js) saves it to the account when the account has no name yet.
//
// The iOS shell's Apple sign-in through the in-app browser goes through the
// same web callback (native.js), so it is covered too. The built-in Apple
// sheet (nativeApple.js) gets the name in the app and sends it with the token;
// it is cleaned by the same joinAppleName.
export const appleNameStore = new AsyncLocalStorage();

const CONTROL = /[\u0000-\u001f\u007f]/g;

/** A first and last name as one clean line (at most 80 characters), or ''. */
export function joinAppleName(firstName, lastName) {
  return [firstName, lastName]
    .filter((part) => typeof part === 'string')
    .map((part) => part.replace(CONTROL, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .slice(0, 80);
}

/** The name in Apple's `user` field, as one line, or '' when there is none. */
export function appleNameFrom(req) {
  if (req?.method !== 'POST') return '';
  if (!/\/callback\/apple(?:[/?]|$)/.test(String(req.url || ''))) return '';
  const raw = req.body?.user;
  if (!raw) return '';
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const name = parsed?.name || {};
    return joinAppleName(name.firstName, name.lastName);
  } catch {
    return '';
  }
}

/**
 * The app's `[...nextauth]` handler: NextAuth as it was, with Apple's name
 * held for the request. Use it in place of `NextAuth(authOptions)`:
 *
 *   export default createAuthHandler(authOptions);
 */
export function createAuthHandler(authOptions) {
  return (req, res) => {
    const name = appleNameFrom(req);
    if (!name) return NextAuth(req, res, authOptions);
    return appleNameStore.run(name, () => NextAuth(req, res, authOptions));
  };
}
