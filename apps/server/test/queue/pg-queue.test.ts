import { afterAll, beforeAll, describe } from 'vitest';
import { PgQueue } from '../../src/queue/index.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from '../helpers/db.js';
import { queueContract } from './contract.js';

describe.skipIf(!hasTestDb)('PgQueue', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await t.drop();
  });

  queueContract('postgres', (name, opts) =>
    Promise.resolve(
      new PgQueue(t.db, {
        name,
        listenUrl: t.url,
        // Fast, deterministic backoff for tests.
        backoff: () => 50,
        ...(opts?.defaultMaxAttempts === undefined
          ? {}
          : { defaultMaxAttempts: opts.defaultMaxAttempts }),
      }),
    ),
  );
});
