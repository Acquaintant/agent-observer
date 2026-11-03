import { runStorageContract } from '@agent-observer/storage/contract';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';

runStorageContract('sqlite (:memory:)', () => createSqliteStorage({ path: ':memory:' }));
