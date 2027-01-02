export const SUPPORTED_SOURCE_GROUPS = [
    {
        category: 'Health & Fitness',
        sources: [
            { name: 'Withings', detail: 'Weight, Body Scan, sleep, AHI, steps, workouts, VO2 max, ECG, HRV, SpO2, BP, PWV & temp (.zip / .csv)' },
            { name: 'Cronometer', detail: 'Daily nutrition & food entries (dailysummary.csv, servings.csv)' }
        ]
    },
    {
        category: 'Location & Calendar',
        sources: [
            { name: 'Google Timeline', detail: 'GPS history, visits & travels (Timeline.json, Semantic Location History, Timeline Edits)' },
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
            { name: 'SFCU', detail: 'Multi-currency transactions & balances (.csv)' },
            { name: 'American Express', detail: 'Credit card statements & activity exports (.csv)' },
            { name: 'Société Générale', detail: 'French EUR bank statements & running balances (.csv)' },
            { name: 'Amazon', detail: 'Retail, Whole Foods & digital content order history (Your_Orders.zip / Order History.csv)' }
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
            { name: 'Any CSV / TSV', detail: 'Dive logs, utility sheets & custom tables with auto-detected types & unit conversion' }
        ]
    }
];
