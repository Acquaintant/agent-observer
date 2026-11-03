import { runStorageContract } from '../contract/run-contract';
import { createEmptyStorage } from './empty-storage';

// Proves the harness wires up and runs; real implementations call it the same way
// (packages/storage-sqlite/test/contract.test.ts, M1).
runStorageContract('empty test double', () => createEmptyStorage(), { fixtures: false });
