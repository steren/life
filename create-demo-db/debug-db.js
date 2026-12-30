import { dbService } from '../src/db.js';
import { cliHost, urlToPath } from '../src/utils/cli-host.js';

const dbPath = urlToPath(new URL('../demo.sqlite', import.meta.url));
const bytes = await cliHost.readBytes(dbPath);
await dbService.connectBytes(bytes, { skipSchemaInit: true });

try {
    console.log('Checking tables...');
    const tables = dbService.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    console.log('Tables found:', tables.map(t => t.name));

    const tablesToCheck = ['activities', 'steps', 'nutrition_daily', 'nutrition_servings'];
    for (const table of tablesToCheck) {
        try {
            const rows = dbService.query(`SELECT count(*) as count FROM "${table}"`);
            console.log(`Count for ${table}:`, rows[0] ? rows[0].count : 0);
        } catch (e) {
            console.log(`Error counting ${table}:`, e.message);
        }
    }
} catch (e) {
    console.error('Debug error:', e);
} finally {
    dbService.close();
}
