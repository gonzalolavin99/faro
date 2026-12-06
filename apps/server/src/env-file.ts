import { existsSync } from 'node:fs';

/** Load `.env` from the working directory if present. Variables already set in the environment win. */
export function loadDotEnv(path = '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path);
}
