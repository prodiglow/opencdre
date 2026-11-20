export * from './types.js';
export * from './pools.js';
export * from './migrate.js';
export * from './scoped.js';
export type { TestDb, TestDbOptions } from './test-db.js';

export async function createTestDb(
  options?: import('./test-db.js').TestDbOptions,
): Promise<import('./test-db.js').TestDb> {
  const mod = await import('./test-db.js');
  return mod.createTestDb(options);
}
