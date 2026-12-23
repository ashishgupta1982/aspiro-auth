// What every provider sign-in does once the person is known: the website's
// (NextAuth's events.signIn, nextauth.js) and the iOS app's built-in Apple
// sheet (nativeApple.js). Both call this one function, so the two can never
// treat an account differently. The takeover rule below is the reason it is
// one function and not two copies.

const OBJECT_ID = /^[a-f0-9]{24}$/i;

/**
 * @param {object} p
 * @param {Function} p.dbConnect
 * @param {object}   p.User         the app's mongoose User model
 * @param {object}   p.user         the adapter's user ({ id, email, ... })
 * @param {object}   p.account      { provider, type, providerAccountId, ... }
 * @param {object}   [p.profile]    the provider's claims
 * @param {string}   [p.appleName]  the name Apple gave on a first sign-in, cleaned
 * @param {Function} [p.onSignIn]   the app's own provider sign-in work
 */
export async function applyProviderSignIn({ dbConnect, User, user, account, profile, appleName, onSignIn }) {
  await dbConnect();
  const update = { lastLoginAt: new Date() };
  if (user?.id && OBJECT_ID.test(user.id)) {
    await User.findByIdAndUpdate(user.id, { $set: update });
  } else if (user?.email) {
    await User.findOneAndUpdate({ email: user.email }, { $set: update });
  }

  // The adapter inserts a Google or Apple account straight into the
  // collection, past the schema, so it has no createdAt. Stamp it from
  // the id's own time, once. Through the driver, because Mongoose drops
  // createdAt from an update. Accounts made before this heal on their
  // next sign-in.
  if (user?.id && OBJECT_ID.test(user.id)) {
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

  // Apple's name, given only on someone's first Apple sign-in. Saved only
  // onto an account with no name, so it never overwrites one the person
  // already has.
  if (account?.provider === 'apple' && appleName && user?.id && OBJECT_ID.test(user.id)) {
    await User.updateOne(
      { _id: user.id, $or: [{ name: { $exists: false } }, { name: null }, { name: '' }] },
      { $set: { name: appleName } }
    );
  }

  // Anything else the app needs on a provider sign-in.
  // NOTE: this runs ONLY for provider sign-ins. Work that must happen on
  // EVERY sign-in has to live in a helper the password, verification and
  // reset routes call too — it will not run here for them.
  if (onSignIn) await onSignIn({ user, account, profile });
}
