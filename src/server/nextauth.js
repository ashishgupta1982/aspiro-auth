import GoogleProviderModule from 'next-auth/providers/google';
import AppleProviderModule from 'next-auth/providers/apple';
import AzureADProviderModule from 'next-auth/providers/azure-ad';
import jwtModule from 'jsonwebtoken';
import { MongoDBAdapter } from '@next-auth/mongodb-adapter';
import { appleNameStore } from './appleName.js';

// next-auth's provider modules and jsonwebtoken are CommonJS. Bundlers apply
// the CJS/ESM interop for you, which is why this is invisible inside a Next app
// — but this package is plain ESM and must also work under raw Node (tests,
// scripts). Without the unwrap, `GoogleProvider` is `{ default: fn }` and calling
// it throws "GoogleProvider is not a function".
const GoogleProvider = GoogleProviderModule.default ?? GoogleProviderModule;
const AppleProvider = AppleProviderModule.default ?? AppleProviderModule;
const AzureADProvider = AzureADProviderModule.default ?? AzureADProviderModule;
const jwt = jwtModule.default ?? jwtModule;

// The NextAuth options every app shares.
//
// Extracted from ChessMaster on 2026-08-26. The three providers are FIXED —
// Google, Apple and email + password, in every app, not configurable. That is
// what keeps this small: with a fixed set there is no capability registry and,
// more importantly, no combination logic. The interaction rules below are
// unconditional rather than something each app has to remember to wire.

// Apple client secrets expire (max 6 months), so generate a fresh one from the
// Sign in with Apple key (.p8) on each boot rather than pasting a static JWT that
// would silently break sign-in later. Set the key + IDs once and it self-renews.
//
// The key arrives in whatever shape the env var was pasted in: the .p8 as it
// is, one line with \n written out, wrapped in quotes, or with its line breaks
// turned to spaces by a single-line box. All of them hold the same base64
// between the same two markers, so the PEM is rebuilt from that.
export function applePrivateKey(raw) {
  const text = String(raw || '').replace(/\\r|\\n/g, '\n');
  const found = text.match(/-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/);
  if (!found) return text;
  const body = found[1].replace(/[^A-Za-z0-9+/=]/g, '');
  return `-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
}

function appleClientSecret() {
  return jwt.sign({}, applePrivateKey(process.env.APPLE_PRIVATE_KEY), {
    algorithm: 'ES256',
    keyid: process.env.APPLE_KEY_ID,
    issuer: process.env.APPLE_TEAM_ID,
    audience: 'https://appleid.apple.com',
    subject: process.env.APPLE_SERVICES_ID, // the Services ID = web clientId
    expiresIn: '180d',
  });
}

// Microsoft's linking rule (0.10.0), as VocabularyBuilder ran it before it
// joined the package: a Microsoft sign-in lands on the existing account with the
// same email, whatever the capitals.
//
// NextAuth's own email linking compares the address exactly. Microsoft gives
// addresses as the tenant typed them (First.Last@school.org), and an account
// made by an app's own Teams sign-in has no `accounts` row at all, so an exact
// match would miss and NextAuth would make a second, empty account. This runs
// before NextAuth looks the account up: it writes (or refreshes) the `accounts`
// row on the existing user, so NextAuth then finds that user by the row.
//
// Known and accepted for now: Microsoft does not say an address is verified, and
// with a multi-tenant app registration a tenant's admin chooses the address. The
// stricter rule (the Azure `oid` + `tid` pair) is in VocabularyBuilder's TODO.md.
async function linkMicrosoftByEmail({ clientPromise, user, account }) {
  if (!user?.email) return;
  const db = (await clientPromise).db();
  const users = db.collection('users');
  const accounts = db.collection('accounts');

  const escaped = user.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const existing = await users.findOne({ email: new RegExp(`^${escaped}$`, 'i') });
  if (!existing) return; // a new person: NextAuth creates the user and the row

  const tokens = {
    refresh_token: account.refresh_token,
    access_token: account.access_token,
    expires_at: account.expires_at,
    token_type: account.token_type,
    scope: account.scope,
    id_token: account.id_token,
    session_state: account.session_state,
  };

  const row =
    (await accounts.findOne({
      userId: existing._id,
      provider: account.provider,
      providerAccountId: account.providerAccountId,
    })) || (await accounts.findOne({ userId: existing._id, provider: account.provider }));

  if (row) {
    await accounts.updateOne(
      { _id: row._id },
      { $set: { ...tokens, providerAccountId: account.providerAccountId } }
    );
  } else {
    await accounts.insertOne({
      userId: existing._id,
      type: account.type,
      provider: account.provider,
      providerAccountId: account.providerAccountId,
      ...tokens,
    });
  }
  user.id = existing._id.toString();
}

/**
 * Build the NextAuth options for an app.
 *
 * @param {object} ctx - { dbConnect, User, clientPromise, onSession, onSignIn, pages }
 */
export function buildAuthOptions(ctx) {
  const { dbConnect, User, clientPromise, onSession, onSignIn, pages } = ctx;

  // `allowDangerousEmailAccountLinking` lets a user who signs in with Apple land on
  // the SAME account as their Google login when the verified email matches — one
  // person = one account. Safe here because Google and Apple both return verified
  // emails. (Edge: Apple "Hide My Email" gives a relay address that won't match.)
  const providers = [
    GoogleProvider({
      clientId: process.env.GOOGLE_ID,
      clientSecret: process.env.GOOGLE_SECRET,
      allowDangerousEmailAccountLinking: true,
    }),
  ];

  // Apple ships in every app but only REGISTERS once its key + IDs exist.
  //
  // This guard is load-bearing, not housekeeping: appleClientSecret() calls
  // .replace() on process.env.APPLE_PRIVATE_KEY, which throws at module load in
  // an app with no Apple credentials — taking down the whole [...nextauth] route
  // and Google sign-in with it. Never register the provider unguarded.
  const appleConfigured =
    process.env.APPLE_SERVICES_ID &&
    process.env.APPLE_TEAM_ID &&
    process.env.APPLE_KEY_ID &&
    process.env.APPLE_PRIVATE_KEY;

  // A key that cannot sign must cost Apple and nothing else. This runs as the
  // module loads, and every route that reads the session loads this module: an
  // error thrown here took down all of VocabularyBuilder's sign-in, Teams
  // included, on 2026-11-12. So it is caught, logged, and Apple stays off.
  let appleSecret = null;
  if (appleConfigured) {
    try {
      appleSecret = appleClientSecret();
    } catch (error) {
      console.error('[aspiro-auth] Apple sign-in is OFF: APPLE_PRIVATE_KEY could not sign.', error?.message || error);
    }
  }

  if (appleSecret) {
    providers.push(
      AppleProvider({
        clientId: process.env.APPLE_SERVICES_ID,
        clientSecret: appleSecret,
        allowDangerousEmailAccountLinking: true,
      })
    );
  }

  // Microsoft is the same shape as Apple: in every app, REGISTERED only where
  // its two env vars exist, so it is dormant everywhere but VocabularyBuilder.
  // The id stays `azure-ad`: existing `accounts` rows carry it. Any tenant
  // (`common`) unless AZURE_AD_TENANT_ID narrows it.
  if (process.env.AZURE_AD_CLIENT_ID && process.env.AZURE_AD_CLIENT_SECRET) {
    providers.push(
      AzureADProvider({
        clientId: process.env.AZURE_AD_CLIENT_ID,
        clientSecret: process.env.AZURE_AD_CLIENT_SECRET,
        tenantId: process.env.AZURE_AD_TENANT_ID || 'common',
        authorization: { params: { scope: 'openid profile email', prompt: 'select_account' } },
        allowDangerousEmailAccountLinking: true,
      })
    );
  }

  // Apple returns its callback as a CROSS-SITE POST (response_mode=form_post from
  // appleid.apple.com). The default SameSite=Lax cookies aren't sent on that request.
  // Without state/PKCE/nonce NextAuth fails with `OAuthCallback`. Without callback-url
  // it quietly falls back to the home page: harmless on the web, but inside the iOS
  // app the in-app browser then stops on the site instead of reaching
  // /api/auth/native/finish, and the app never signs in (server/native.js). On HTTPS we
  // relax just those four to SameSite=None; Secure. Google (top-level GET) + local dev
  // unaffected.
  const useSecureCookies = process.env.NODE_ENV === 'production';
  const crossSiteOptions = { httpOnly: true, sameSite: 'none', path: '/', secure: true };
  const appleFriendlyCookies = useSecureCookies
    ? {
        state: { name: '__Secure-next-auth.state', options: crossSiteOptions },
        pkceCodeVerifier: { name: '__Secure-next-auth.pkce.code_verifier', options: crossSiteOptions },
        nonce: { name: '__Secure-next-auth.nonce', options: crossSiteOptions },
        callbackUrl: { name: '__Secure-next-auth.callback-url', options: crossSiteOptions },
      }
    : undefined;

  return {
    providers,
    adapter: MongoDBAdapter(clientPromise),
    cookies: appleFriendlyCookies,
    pages: { signIn: '/signin', error: '/signin', ...(pages || {}) },

    events: {
      async signIn({ user, account, profile }) {
        await dbConnect();
        const update = { lastLoginAt: new Date() };
        if (user?.id && /^[a-f0-9]{24}$/i.test(user.id)) {
          await User.findByIdAndUpdate(user.id, { $set: update });
        } else if (user?.email) {
          await User.findOneAndUpdate({ email: user.email }, { $set: update });
        }

        // The adapter inserts a Google or Apple account straight into the
        // collection, past the schema, so it has no createdAt. Stamp it from
        // the id's own time, once. Through the driver, because Mongoose drops
        // createdAt from an update. Accounts made before this heal on their
        // next sign-in.
        if (user?.id && /^[a-f0-9]{24}$/i.test(user.id)) {
          const _id = new User.base.Types.ObjectId(user.id);
          await User.collection.updateOne(
            { _id, createdAt: { $exists: false } },
            { $set: { createdAt: _id.getTimestamp() } }
          );
        }

        // ── The rule that makes Google + email safe together ──────────────────
        //
        // Google and Apple both return verified addresses, so an OAuth sign-in
        // proves ownership — record it.
        //
        // The `$unset` is the important half. `allowDangerousEmailAccountLinking`
        // means a Google sign-in lands on any existing account with the same
        // email, INCLUDING one someone else created by registering a password on
        // an address they didn't own. That password was never verified, so it was
        // never proven to belong to anyone. Marking the address verified without
        // clearing it would promote that stranger's credential into a working
        // login on the real owner's account. Dropping it costs a legitimate user
        // nothing — they can set a password any time via "Forgot password", which
        // proves mailbox control first.
        //
        // This lived in each app and was MISSING from ChessMaster until
        // 2026-08-26. Nothing in the code could reveal its absence, which is
        // precisely why it belongs here rather than in a checklist.
        if (user?.email) {
          const dbUser = await User.findOne({ email: user.email }).select('+password emailVerified');
          if (dbUser && !dbUser.emailVerified) {
            const patch = { $set: { emailVerified: new Date() } };
            if (dbUser.password) {
              patch.$unset = {
                password: '',
                emailVerificationToken: '',
                emailVerificationExpires: '',
              };
            }
            await User.updateOne({ _id: dbUser._id }, patch);
          }
        }

        // Apple's name, given only on someone's first Apple sign-in and held
        // by createAuthHandler (appleName.js). Saved only onto an account with
        // no name, so it never overwrites one the person already has.
        const appleName = account?.provider === 'apple' ? appleNameStore.getStore() : '';
        if (appleName && user?.id && /^[a-f0-9]{24}$/i.test(user.id)) {
          await User.updateOne(
            { _id: user.id, $or: [{ name: { $exists: false } }, { name: null }, { name: '' }] },
            { $set: { name: appleName } }
          );
        }

        // Anything else the app needs on a provider sign-in.
        // NOTE: events.signIn fires ONLY for provider sign-ins. Work that must
        // happen on EVERY sign-in has to live in a helper the password,
        // verification and reset routes call too — it will not run here for them.
        if (onSignIn) await onSignIn({ user, account, profile });
      },
    },

    callbacks: {
      async signIn({ user, account }) {
        if (account?.provider === 'azure-ad') {
          await linkMicrosoftByEmail({ clientPromise, user, account });
        }
        return true;
      },
      redirect: async ({ url, baseUrl }) => {
        if (url.startsWith('/')) return `${baseUrl}${url}`;
        if (new URL(url).origin === baseUrl) return url;
        return baseUrl;
      },
      session: async ({ session, user }) => {
        // The adapter already handed us a user document, so seed from that
        // first: on its own it is enough to render an app.
        session.userId = user.id;
        session.user.id = user.id;

        // Then enrich from the app's own User model.
        //
        // A failure here must NOT be fatal. This callback runs on EVERY
        // request, so throwing out of it doesn't break one page — it takes the
        // whole app down over a field. On failure the adapter-seeded values
        // above carry the session, and the next request tries again.
        //
        // There is deliberately no timeout knob here. Bounding how long a
        // broken connection hangs is `serverSelectionTimeoutMS` on the app's
        // own Mongo client, which this package is handed after the fact and
        // cannot configure. Measuring the problem in the wrong layer is not
        // the same as fixing it.
        let dbUser = null;
        let enrichFailed = false;

        try {
          await dbConnect();
          dbUser = await User.findOne({ email: user.email });
          if (dbUser?._id) session.user.id = dbUser._id.toString();
        } catch (error) {
          enrichFailed = true;
          console.error('[aspiro-auth] session enrich failed:', error?.message || error);
        }

        // Per-app session fields (role, isAdmin, and whatever else the client
        // reads). A field the UI reads but the callback never sets renders as
        // undefined — the UI quietly disappears rather than erroring, which is
        // how GolfSoc lost its whole super-admin surface.
        //
        // `enrichFailed` tells onSession that dbUser is null because the lookup
        // BROKE, not because there is no such user. The difference matters to
        // any onSession that provisions: creating an account on a failed read
        // would be creating one that already exists.
        return onSession ? onSession({ session, user, dbUser, enrichFailed }) : session;
      },
    },
  };
}
