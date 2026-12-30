import { dbService } from '../src/db.js';
import { cliHost, urlToPath } from '../src/utils/cli-host.js';

const dbPath = urlToPath(new URL('../demo.sqlite', import.meta.url));

console.log('Verifying demo.sqlite...');
const bytes = await cliHost.readBytes(dbPath);
await dbService.connectBytes(bytes, { skipSchemaInit: true });

try {
    const tables = dbService.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    const tableList = tables.map(t => t.name);
    console.log('Tables:', tableList);

    for (const table of tableList) {
        const rows = dbService.query(`SELECT count(*) as count FROM "${table}"`);
        console.log(`${table}: ${rows[0] ? rows[0].count : 0} rows`);
    }

    if (tableList.includes('electricity_hourly')) {
        const rows = dbService.query('SELECT timestamp FROM electricity_hourly LIMIT 1');
        if (rows[0]) {
            console.log(`Sample electricity_hourly timestamp: ${rows[0].timestamp} (Type: ${typeof rows[0].timestamp})`);
        }
    }
} catch (e) {
    console.error('Verification error:', e);
} finally {
    dbService.close();
}
