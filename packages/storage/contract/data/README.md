# Contract test data

Golden `IngestBatch` JSON files used by `runStorageContract` (`../run-contract.ts`). The specs
commit these batches into the store under test and then assert the query results.

Provenance: the batches are produced in M1 by the ingest package's tests, by running the
adapters and the assembler over the redacted sample sessions in the repository's `fixtures/`
directory, and are regenerated whenever the adapters or the assembler change. They are checked
in here (rather than read from `fixtures/` at test time) because `storage` may depend only on
`model` (architecture.md §2): the contract suite must not import adapters or ingest.

The directory is empty in M0; the specs that need it are `it.todo`.
