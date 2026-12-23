import { createHash, createPublicKey } from 'crypto';
import jwtModule from 'jsonwebtoken';
import { MongoDBAdapter } from '@next-auth/mongodb-adapter';
import { createDbSession } from './session.js';
import { joinAppleName } from './appleName.js';
import { applyProviderSignIn } from './signInRules.js';

// CommonJS under raw Node; see the same unwrap in nextauth.js.
const jwt = jwtModule.default ?? jwtModule;

// Sign in with Apple from the iOS app's built-in sheet (Face ID, no web page).
//
// Apple's standard flow for an app: the app asks iOS for the sheet
// (AuthenticationServices, through the app's own AppleSignIn bridge), Apple
// returns an identity token, a JWT it signed, and the server checks it before
// trusting a word of it. The webview half is nativeSignIn.js; this is the
// server half. Google still goes through the in-app browser (native.js).
//
// What makes the token trustworthy, all checked below:
//   - Apple's signature, against Apple's published keys (RS256 only);
//   - the issuer is Apple, and the audience is THIS app's bundle id, so a
//     token Apple issued to any other app or website is refused;
//   - it has not expired;
//   - its nonce is the SHA-256 of the secret the webview sent with it. The
//     webview made that secret for this one sign-in and gave Apple only its
//     hash, so a token caught on its way out cannot be replayed.
//
// The person is then found exactly as NextAuth finds a web Apple sign-in
// (next-auth/core/lib/callback-handler.js): by the Apple account first, then by
// email (every app links providers by email), else a new user; through the
// same adapter, so the rows look the same. Then the same rules as a web sign-in
// (signInRules.js), and a database session of the webview's own.

const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_KEYS_URL = 'https://appleid.apple.com/auth/keys';
const KEYS_TTL_MS = 24 * 60 * 60 * 1000;
const REFETCH_GAP_MS = 60 * 1000; // an unknown key id refetches at most once a minute
const B64URL_43 = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url
const FAILED = 'Sign-in could not be completed. Please try again.';

let keyCache = { keys: new Map(), fetchedAt: 0 };

async function fetchAppleKeys() {
  const res = await fetch(APPLE_KEYS_URL);
  if (!res.ok) throw new Error(`Apple keys answered ${res.status}`);
  const { keys = [] } = await res.json();
  const map = new Map();
  for (const jwk of keys) {
    if (jwk.kty === 'RSA' && jwk.kid) map.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
  }
  keyCache = { keys: map, fetchedAt: Date.now() };
}

// Apple rotates its keys now and then; a token signed with a new one arrives
// before the cache knows it, so an unknown key id refetches, but not more than
// once a minute (a token with a made-up kid cannot make this hammer Apple).
async function appleKey(kid) {
  const age = Date.now() - keyCache.fetchedAt;
  if (!keyCache.fetchedAt || age > KEYS_TTL_MS || (!keyCache.keys.has(kid) && age > REFETCH_GAP_MS)) {
    await fetchAppleKeys();
  }
  return keyCache.keys.get(kid) || null;
}

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

/**
 * Check an identity token from the Apple sheet. Returns its claims, or throws
 * with the reason (logged, never shown).
 */
export async function verifyAppleIdentityToken(token, { audience, nonce }) {
  const decoded = jwt.decode(String(token || ''), { complete: true });
  if (!decoded?.header?.kid) throw new Error('not a signed token');
  const key = await appleKey(decoded.header.kid);
  if (!key) throw new Error('unknown Apple key');

  const claims = jwt.verify(token, key, { algorithms: ['RS256'], issuer: APPLE_ISSUER, audience });
  if (!claims.sub) throw new Error('no subject');
  if (!nonce || claims.nonce !== sha256Hex(nonce)) throw new Error('nonce does not match');
  return claims;
}

/** POST {identityToken, nonce, firstName?, lastName?} — runs in the webview. */
export function createNativeAppleHandler({ clientPromise, dbConnect, User, audience, onSignIn, checkRate, getClientIP }) {
  return async function handler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', ['POST']);
      return res.status(405).json({ error: 'Method not allowed' });
    }
    // JSON only, for the reason in native.js's redeem: another website's form
    // can never send it, so it cannot sign this browser into its own account.
    if (!String(req.headers?.['content-type'] || '').toLowerCase().startsWith('application/json')) {
      return res.status(415).json({ error: FAILED });
    }
    if (!checkRate(getClientIP(req), 'AUTH_API').allowed) {
      return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    }

    const { identityToken, nonce, firstName, lastName } = req.body || {};
    if (typeof identityToken !== 'string' || identityToken.length > 4096 || !B64URL_43.test(String(nonce || ''))) {
      return res.status(400).json({ error: FAILED });
    }

    let claims;
    try {
      claims = await verifyAppleIdentityToken(identityToken, { audience, nonce });
    } catch (error) {
      console.error('[aspiro-auth] native Apple token refused:', error?.message || error);
      return res.status(401).json({ error: FAILED });
    }

    try {
      const adapter = MongoDBAdapter(clientPromise);
      const account = { provider: 'apple', type: 'oauth', providerAccountId: String(claims.sub) };
      const email = typeof claims.email === 'string' ? claims.email : undefined;

      let user = await adapter.getUserByAccount({ provider: 'apple', providerAccountId: account.providerAccountId });
      if (!user) {
        // Same order and shapes as NextAuth's: an existing account with this
        // email takes the Apple account (Apple's addresses are verified);
        // otherwise a new user, unverified until the rules below verify it.
        if (!email) throw new Error('first Apple sign-in carried no email');
        user = await adapter.getUserByEmail(email);
        if (!user) user = await adapter.createUser({ name: undefined, email, image: null, emailVerified: null });
        await adapter.linkAccount({ ...account, userId: user.id });
      }

      await applyProviderSignIn({
        dbConnect, User, user, account, profile: claims,
        appleName: joinAppleName(firstName, lastName),
        onSignIn,
      });

      await createDbSession({ clientPromise, userId: user.id, res });
      return res.status(200).json({ ok: true });
    } catch (error) {
      console.error('[aspiro-auth] native Apple sign-in failed:', error?.message || error);
      return res.status(500).json({ error: FAILED });
    }
  };
}
