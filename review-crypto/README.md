# Review HPKE provider

The browser and background writer use the same Go 1.27.5 standard-library HPKE
provider. Build the pinned module with `./review-crypto/build.sh` on a machine
with that Go toolchain. The build copies the matching Go JavaScript runtime and
license alongside the WASM module. The resulting module's SHA-256 is
`b0dde1bd75581ca4546dc2ef78d88532dfedebe2f600fff59f8e013fd1be94a9`.

The HPKE suite uses MLKEM768-X25519 (KEM 0x647a), HKDF-SHA256 and
ChaCha20-Poly1305. Go implements the composite key exchange, key schedule and
AEAD. Semality supplies the recipient and an authenticated array of application
identifiers. The PQ KEM follows the IETF HPKE PQ draft. [Go API](https://pkg.go.dev/crypto/hpke@go1.27.5) · [PQ HPKE draft](https://datatracker.ietf.org/doc/draft-ietf-hpke-pq/) · [HPKE RFC](https://www.rfc-editor.org/rfc/rfc9180.html)

Trail of Bits reviewed underlying components in the then-current Go
cryptographic libraries in 2025, including ML-KEM and elliptic-curve code. That
report predates Go's standard-library HPKE implementation. Its scope omits this
release's browser/worker bridge, compiled WASM artifact and Semality integration.
The review of these changes used upstream RFC and PQ vectors on native and WASM
targets, plus independent two-way interoperability with HPKE.js 1.10.1,
`@hpke/hybridkem-x-wing` 0.7.1 and `@hpke/chacha20poly1305` 1.8.1.
[Go audit summary](https://go.dev/blog/tob-crypto-audit) · [Independent audit](https://github.com/trailofbits/publications/blob/d47e8fafa7e3323e5620d228f2f3f3bf58ed5978/reviews/2025-03-google-gocryptographiclibraries-securityreview.pdf)

Run `node --test test/hybrid-history.test.ts` for authorization, legacy archive
migration and rollout fences. With Playwright Chromium, Firefox and WebKit
installed, `npm run test:hybrid-review-browsers` exercises fresh-profile
decryption of direct and archived messages, labels, threads and reports. It also verifies archive confirmations, damaged archive handling and local follow-ups. Release operators can find
the reader-first rollout and rollback procedure in [the architecture guide](../docs/architecture.md#hybrid-deployment-and-rollback).
