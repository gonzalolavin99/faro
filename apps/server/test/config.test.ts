import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const base = { FARO_DATABASE_URL: 'postgres://u:p@localhost:5432/faro' };

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      host: '0.0.0.0',
      port: 3000,
      logLevel: 'info',
      migrateOnBoot: true,
      shutdownTimeoutMs: 10_000,
      redisUrl: undefined,
    });
    expect([...c.roles]).toEqual(['ingest', 'worker', 'api', 'web']);
  });

  it('parses roles, numbers and booleans', () => {
    const c = loadConfig({
      ...base,
      FARO_ROLES: ' worker , ingest',
      FARO_PORT: '8080',
      FARO_MIGRATE_ON_BOOT: 'false',
    });
    expect([...c.roles]).toEqual(['worker', 'ingest']);
    expect(c.port).toBe(8080);
    expect(c.migrateOnBoot).toBe(false);
  });

  it('treats empty strings as unset', () => {
    expect(loadConfig({ ...base, FARO_REDIS_URL: '', FARO_PORT: '' }).port).toBe(3000);
  });

  it('reports every problem at once', () => {
    try {
      loadConfig({ FARO_PORT: 'abc', FARO_ROLES: 'ingest,cron', FARO_REDIS_URL: 'http://x' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const problems = (err as ConfigError).problems.join('\n');
      expect(problems).toContain('FARO_DATABASE_URL');
      expect(problems).toContain('FARO_PORT');
      expect(problems).toContain('FARO_ROLES');
      expect(problems).toContain('FARO_REDIS_URL');
    }
  });

  it('rejects non-postgres database URLs', () => {
    expect(() => loadConfig({ FARO_DATABASE_URL: 'mysql://x' })).toThrow(ConfigError);
  });
});
