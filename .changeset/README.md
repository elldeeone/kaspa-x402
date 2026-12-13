# Changesets

This directory tracks release notes and version bumps for the four public
`@kaspa-x402/*` SDK packages (`core`, `covenant`, `client`, `server`), which
advance together as a fixed version group.

Run `npx changeset` to add a changeset for a user-facing change. Merging
changesets to `main` opens or updates the standing `Version Packages` pull
request via `.github/workflows/version-packages.yml`.

npm publication remains controlled exclusively by
`.github/workflows/publish-sdk-release.yml` and the `npm-release` GitHub
Environment.
