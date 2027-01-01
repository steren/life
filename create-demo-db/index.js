import { runCli } from '../life.js';
import { applyExitCode, cliHost, urlToPath } from '../src/utils/cli-host.js';

const dbPath = urlToPath(new URL('../demo.sqlite', import.meta.url));
const samplesDir = urlToPath(new URL('../data-samples', import.meta.url));
const diveLogsCsvPath = urlToPath(new URL('../data-samples/health/dive-logs.csv', import.meta.url));

if (await cliHost.exists(dbPath)) {
    try {
        await cliHost.remove(dbPath);
    } catch (e) {
        console.error("Could not delete existing DB, maybe it's open?", e);
    }
}

console.log('Generating demo database using life.js...');
let exitCode = await runCli([
    'import',
    dbPath,
    samplesDir,
    '--demo',
    '--location',
    '1234 STREET, MOUNTAIN VIEW CA 900003863'
]);
if (exitCode === 0) {
    exitCode = await runCli(['import', dbPath, diveLogsCsvPath, '--table', 'dives', '--source', 'divelog', '--demo']);
}
if (exitCode === 0) {
    console.log('Demo database successfully generated.');
} else {
    console.error('Failed to generate demo database.');
    applyExitCode(exitCode);
}
