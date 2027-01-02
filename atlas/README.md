# codecomfy-vscode: how it works

Mapped at 2027-01-02 from commit 7cfdf92 by Atlas 1.28.0.

## What this is

9 parts, mostly TypeScript (55 files), JavaScript (5), Astro (3) and CSS (2). Work enters through 4 doors; CI and Build and Release each reach 5 parts, and CI is followed because a pull request goes through it. It publishes to the VS Code Marketplace. It deploys a site to GitHub Pages.

## What changed since 2027-01-02 (4963a49)

Nothing structural changed since 2027-01-02; 1 file added and 8 changed content.

## What comes in

1. **CI.** On a pull request to main; on a push to main touching 9 paths; or by hand. Runs test/register-vscode-stub.js, site/astro.config.mjs, site/src/ and 28 more; builds src/ and test/; checks eslint.config.mjs, scripts/ and site/.
2. **Build and Release.** When a tag matching `v*` is pushed; or by hand. Runs test/register-vscode-stub.js and test/unit/; builds src/ and test/; checks eslint.config.mjs, scripts/ and site/.
3. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
4. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`29 10 * * 0`), Sunday at 10:29 UTC; or by hand. Runs no file this map can see.

## What happens through CI

1. The workflow runs site/astro.config.mjs and site/src/ in the site and test/register-vscode-stub.js and test/unit/ in test; it builds src/ in src and test/ in test; it checks eslint.config.mjs in the repository root, scripts/ in scripts and site/ in the site.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Build and Release** runs test/register-vscode-stub.js and test/unit/, builds src/ and test/, checks eslint.config.mjs, scripts/ and site/, creates a GitHub release on a tag push, and publishes to the VS Code Marketplace when run by hand.

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

## What breaks what

- **the site** is imported by no other part and sits on the path of 3 doors.
- **src** is imported only from tests, by 1 part (test), and sits on the path of 2 doors.
- **the repository root** is imported by no other part and sits on the path of 2 doors.
- **scripts** is imported by no other part and sits on the path of 2 doors.
- **test** is imported by no other part and sits on the path of 2 doors.
- **src/kb/nodes.json** is written by scripts and read by scripts and src; a hand edit reaches every reader.
- **src/kb/presets.json** is written by scripts and read by scripts and src; a hand edit reaches every reader.

## What tends to change together

- **src/engines/comfyServerEngine.ts** and **src/extension.ts** changed together in 4 of 6 commits, inside the src part.

Confidence is low: fewer than 25 source files reach 10 revisions in the window.

Window: 180 days; a pair counts from 3 shared commits, since 0 source files reach 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

- **scripts** is imported by no test.

## Written but never read

Every written place has a reader.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

- **src/kb/nodes.json** is written by scripts/sync-kb.mjs.
- **src/kb/presets.json** is written by scripts/sync-kb.mjs.

## Hand-authored

People write .github/, docs/, the repository root and site/. The data in assets/ and schemas/ is written by no code this map names; 2 writes with paths built at run time may land here.

## Where to start

CI runs no code this map can follow; it only checks code, so there is no path of files to read in order.

## What this map cannot see

- 1 import could not be resolved: `test/helpers.ts` imports a path built at run time.
- 2 writes and 6 reads use paths built at run time and are not named here.
- 20 writes and 50 reads go to a path their caller passes, not to this repository.
- 4 commands are built at run time and not followed.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
