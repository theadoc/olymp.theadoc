# olymp.theadoc

One learner account connects theadoc, theadoc-desktop and theadoc-mobile across devices. Sign-in enables automatic end-to-end encrypted sync of the entire personal base between the learner's devices while they are online at the same time. Each synced app holds a local copy of all records and attachment bytes, including kinds its own UI never renders. New theadoc clients can interoperate by understanding existing gestalts.

The server manages accounts and device sessions and relays encrypted changes between connected devices. It stores no learner data, so running it stays cheap and its storage does not grow with use. Clients unlock the base, commit local changes and reconcile them with each other. Keep the sign-up and sign-in experience turnkey, reusing the existing OPAQUE-based flow. schule.theadoc operates independently.

## Data ownership

Learners can use participating apps locally before choosing to sign in. Keep the active account's replica clearly scoped to that account. Every device holds the complete data; another device of the same account restores a lost one while both are online. Deletions also replicate. The service cannot restore data once every device is gone, so status and account wording must not suggest a server backup.
