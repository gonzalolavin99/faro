// Run in a child process: node --conditions=source --import tsx crash.ts <dsn> <mode>
import * as faro from '@faro/sdk-node';

const [dsn = '', mode = 'uncaught'] = process.argv.slice(2);
faro.init({ dsn, release: 'crash@1' });
faro.addBreadcrumb({ category: 'custom', message: 'about to crash' });

if (mode === 'uncaught') {
  setTimeout(() => {
    throw new Error('child crashed');
  }, 10);
} else if (mode === 'rejection') {
  void Promise.reject(new Error('child rejected'));
} else if (mode === 'handled') {
  process.on('uncaughtException', () => {
    process.stdout.write('app handler ran\n');
    setTimeout(() => process.exit(0), 300);
  });
  setTimeout(() => {
    throw new Error('handled by app');
  }, 10);
}
