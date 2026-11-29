# Public release sanitization

This repository was prepared for public release with a clean, single-commit history.

## Removed from the public tree

- Machine-specific raw host traces and performance sample files.
- Extracted OpenChamber runtime bundles.
- Heap snapshots and allocation profiles.
- Diagnostic preloads and local CDP/host-driving helpers.
- Local installer paths, user-profile paths, CDP URLs, storage IDs, and real OpenCode session/message IDs.

## Retained

- Extension source and built artifacts.
- Hermetic tests and reproducible performance harness.
- Sanitized pagination/accounting fixtures with pseudonymous IDs.
- Synthetic UI screenshots without EXIF metadata.
- Specifications, architecture/plan documents, stage reports, review records, accepted-deviation decision, TODO, and future-spec documents.

## Verification

- No credentials, private keys, tokens, cookies, or credential-bearing URLs were found in the sanitized tree.
- `npm run check` passes before the clean release commit is created.
- Raw diagnostics were intentionally omitted rather than rewritten as release evidence.
