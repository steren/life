export const SUPPORTED_SOURCE_GROUPS = [
    {
        category: 'Health & Fitness',
        sources: [
            { name: 'Withings', detail: 'Weight, sleep, steps, workouts, BP, temp (.zip / .csv)' },
            { name: 'Cronometer', detail: 'Daily nutrition & food entries (dailysummary.csv, servings.csv)' },
            { name: 'Dive Logs', detail: 'Scuba dive logbooks (.csv)' }
        ]
    },
    {
        category: 'Location & Calendar',
        sources: [
            { name: 'Google Timeline', detail: 'GPS history & place visits (Timeline.json)' },
            { name: 'Google Calendar', detail: 'Events & recurring schedules (.ics / .zip)' }
        ]
    },
    {
        category: 'Energy & Water',
        sources: [
            { name: 'PG&E', detail: 'Electric & natural gas Green Button (.csv)' },
            { name: 'Tesla', detail: 'Solar, Powerwall & EV charging (.csv)' },
            { name: 'Flume', detail: 'Home water usage (.csv)' }
        ]
    },
    {
        category: 'Finance',
        sources: [
            { name: 'SFCU & Bank CSVs', detail: 'Multi-currency transactions & balances (.csv)' },
            { name: 'American Express', detail: 'Credit card statements & activity exports (.csv)' },
            { name: 'Société Générale', detail: 'French EUR bank statements & running balances (.csv)' }
        ]
    },
    {
        category: 'Music & Social',
        sources: [
            { name: 'Spotify', detail: 'Streaming history (.json / .zip)' },
            { name: 'Twitter / X', detail: 'Posts archive (tweets.js / .zip)' }
        ]
    },
    {
        category: 'Custom Spreadsheets',
        sources: [
            { name: 'Any CSV / TSV', detail: 'Interactive column mapper with auto-detected types & unit conversion' }
        ]
    }
];
