import * as faro from '@faro/sdk-node';
import { scenarios, type ScenarioName } from './scenarios.js';

/**
 * npm run demo -- [all|type|range|payment|json|message|crash|rejection]
 * Requires FARO_DSN (print one with `npm run project:create -- --slug demo`).
 */
const dsn = process.env.FARO_DSN;
if (!dsn) {
  process.stderr.write('Set FARO_DSN (run: npm run project:create -- --slug demo)\n');
  process.exit(1);
}

faro.init({
  dsn,
  release: process.env.FARO_RELEASE ?? 'demo@1.0.0',
  environment: 'development',
  debug: true,
});
faro.setTag('app', 'demo');

const arg = process.argv[2] ?? 'all';
const names = arg === 'all' ? (Object.keys(scenarios) as ScenarioName[]) : [arg];

for (const name of names) {
  if (name === 'crash') {
    setTimeout(() => {
      throw new Error('demo crashed on purpose');
    }, 0);
    continue;
  }
  if (name === 'rejection') {
    void Promise.reject(new Error('demo promise rejected on purpose'));
    continue;
  }
  if (name === 'message') {
    faro.captureMessage('Demo checkout took 12s', 'warning');
    continue;
  }
  const run = scenarios[name as ScenarioName] as (() => unknown) | undefined;
  if (!run) {
    process.stderr.write(`Unknown scenario "${name}"\n`);
    process.exitCode = 1;
    continue;
  }
  faro.addBreadcrumb({ category: 'custom', message: `running scenario ${name}` });
  try {
    run();
  } catch (err) {
    const id = faro.captureException(err, { tags: { scenario: name } });
    process.stdout.write(`captured ${name}: ${id ?? '(not sent)'}\n`);
  }
}

if (!names.includes('crash') && !names.includes('rejection')) {
  const ok = await faro.flush(5_000);
  process.stdout.write(ok ? 'all events sent\n' : 'some events could not be sent\n');
}
