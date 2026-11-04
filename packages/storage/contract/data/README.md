# Contract test data

Golden `IngestBatch` data used by `runStorageContract` (`../run-contract.ts`). The specs commit
these batches into the store under test and then assert the query results.

One gzipped JSON file per fixture, `<agent>-<fixture>.json.gz`, in the `GoldenData` format of
`../../src/golden.ts`: the fixture's file registrations (paths relative to the repository root),
the batches of a single-pass ingest (`single`), the batches of the same fixture ingested in
several appended chunks (`chunked`, which exercises `truncateFrom`), and a few raw line samples.
Byte payloads are encoded as `{"$utf8": ...}` / `{"$b64": ...}`. Raw chunks are left out of the
batches (they are a verbatim copy of the fixture); the raw archive is tested with `rawSamples`
and `putRawChunk`.

Provenance: `packages/ingest/test/golden.test.ts` produces the data by running the Claude Code
and Codex adapters and the assembler over the redacted sample sessions in `fixtures/claude-code/`
and `fixtures/codex/`, and fails when the checked-in files are stale. Regenerate after changing the adapters or the assembler:

    UPDATE_GOLDEN=1 pnpm vitest run packages/ingest/test/golden.test.ts

The data is checked in here (rather than produced at test time) because `storage` may depend
only on `model` (architecture.md §2): the contract suite must not import adapters or ingest.
