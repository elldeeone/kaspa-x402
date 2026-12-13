---
"@kaspa-x402/core": patch
---

Release pipeline hardening and npm OIDC Trusted Publishing migration:

- Harden the SDK release publisher against npm CDN lag and partial publishes (#51).
- Migrate SDK publishing to npm OIDC Trusted Publishing with provenance attestations and automate the Cloudflare Pages release deploy hook (#52).
