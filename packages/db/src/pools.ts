import pg from 'pg';
import type { CreatePoolsConfig, CreatedPools } from './types.js';

const { Pool } = pg;

/**
 * Creates independent pg.Pool instances for any configured role URLs
 * (`adminUrl`, `appUrl`, `proxyUrl`).
 */
export function createPools(config: CreatePoolsConfig): CreatedPools {
  const pools: CreatedPools = {};
  const maxOption = config.max !== undefined ? { max: config.max } : {};

  if (config.adminUrl) {
    pools.adminPool = new Pool({ connectionString: config.adminUrl, ...maxOption });
  }
  if (config.appUrl) {
    pools.appPool = new Pool({ connectionString: config.appUrl, ...maxOption });
  }
  if (config.proxyUrl) {
    pools.proxyPool = new Pool({ connectionString: config.proxyUrl, ...maxOption });
  }

  return pools;
}
