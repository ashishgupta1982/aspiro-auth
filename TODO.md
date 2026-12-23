# TODO — @aspiro/auth

Open items for this package. Delete each once it's done.

## package-lock.json names an older version

`package.json` is 0.11.0 but `package-lock.json` still says 0.10.6 (its top
`version` and `packages[""].version`). Harmless: the apps install the package
from its git tag, not through this lock file. Fix with `npm install
--package-lock-only` and commit the lock file alone, at the next release.
