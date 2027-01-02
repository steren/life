# Retrieving Data

This guide provides step-by-step instructions for AI agents (and users) to download raw data exports from each supported service and import them into a local Life SQLite database.

For details on how each downloaded file is parsed and mapped to SQLite tables, see [Data Importers](importers.md) and [Database Schema](schema.md).

## General Instructions for Agents

1. **Authentication & Security Boundaries**:
   * Operate inside the user's browser session. If a site asks to sign in, enter a 2FA/MFA code, re-verify identity, or complete a CAPTCHA / human check, **pause immediately and ask the user to complete authentication directly**, then resume once signed in.
   * Never ask for, read, or enter raw passwords, 2FA codes, or banking credentials on the user's behalf.
2. **Date Ranges & File Formats**:
   * For a first-time import, choose **All Time** (or the maximum available historical range).
   * For incremental updates, check the latest existing date in the database first (`node life.js summary <db_path>` or query `MAX(timestamp)` / `MAX(date)`) and export from that date forward.
   * Always select **CSV**, **JSON**, or **ICS** rather than PDF or XML.
3. **Device-Only & Asynchronous Exports**:
   * **Direct Web Downloads** (Cronometer, Google Calendar, PG&E, Flume, SFCU, American Express, Société Générale) finish immediately in the browser.
   * **Asynchronous Archives** (Withings, Amazon, Spotify, Twitter / X) queue an export job and email a download link hours or days later — submit the request, tell the user to confirm any verification email, and import the `.zip` once ready.
   * **Phone-Only Exports** (Google Timeline, Tesla) must be triggered from the user's mobile device and transferred to the computer.
4. **Importing into Life**:
   * **CLI (Built-in Provider Files / `.zip`, `.tar.gz` & `.tgz` Archives / Folders)**:
     ```bash
     node life.js import <db_path> <file_or_folder_path> --skip-unchanged --backup
     ```
   * **CLI Direct CSV Push (`--table`, for Agents Pushing Scraped / API / Spreadsheet Data)**:
     When pushing data from an unsupported service, custom spreadsheet, API response, or scraped table, inspect the target table schema with `node life.js schema [table_name]` and import CSV/TSV from a file or directly over `stdin` (`-`):
     ```bash
     # 1. Discover all target tables or exact columns + unit-conversion helpers for a table:
     node life.js schema
     node life.js schema transactions

     # 2. Push CSV rows directly via stdin (-) or a .csv/.tsv file:
     node life.js import <db_path> - --table transactions --account "Amex Gold" --currency USD --source amex --backup <<'CSV'
     timestamp,description,amount_cents,category,note
     2026-04-10,BLUE BOTTLE COFFEE,-675,Dining,Morning espresso
     CSV

     # Or map existing third-party CSV column names without rewriting the file:
     node life.js import <db_path> amex.csv --table transactions --account "Amex" --source amex --map "Amount=_amount_major_inverted" --backup
     ```
   * **Web UI**: Navigate to `#/import`, leave **Type** and **Provider** set to `(Auto-detect)`, check **Skip unchanged files**, and select the downloaded file(s), folder, or `.zip` / `.tar.gz` / `.tgz` archive — or copy cells directly from Google Sheets / CSV and press `Ctrl+V` / `⌘V` (or click **Paste Sheet / CSV…**) to map and import without downloading a file first.

## Quick Reference

| Provider | Retrieval Method | Entry Point | Expected Files |
| :--- | :--- | :--- | :--- |
| **Cronometer** | Web browser (instant) | `https://cronometer.com/#account` | `dailysummary.csv`, `servings.csv` |
| **Withings** | Web archive (email `.zip`) | `https://account.withings.com/export/my_data?selecteduser=<USER_ID>` | `.zip` (`weight.csv`, `sleep.csv`, `raw_bed_sleep-state.csv`, `raw_tracker_sleep-state.csv`, `activities.csv`, `aggregates_steps.csv`, `aggregates_distance.csv`, `aggregates_calories_earned.csv`, `bp.csv`, `height.csv`, `body_temperature.csv`) |
| **Dive Logs (Custom CSV)** | Spreadsheet paste / `--table dives` | Google Sheets / custom CSV | Any dive log `.csv` / pasted sheet |
| **Google Timeline** | Phone Settings (on-device) | Phone `Settings > Location > Location Services > Timeline` | `Timeline.json` |
| **Google Calendar** | Web browser (instant) | `https://calendar.google.com/calendar/r/settings/export` | `.zip` of `.ics` files (or single `.ics`) |
| **PG&E** | Web browser (instant) | `https://myaccount.pge.com/myaccount/apex/myAcct_VF_GreenButton` | Electric `.csv`, Natural gas `.csv` |
| **Tesla** | Mobile app | Tesla App > `Energy` > `Month` > `Download` | CSV / `data` |
| **Flume** | Web browser (instant) | `https://portal.flumewater.com/dashboard?since=<START_ISO>&until=<END_ISO>&scale=month` | `flume.csv` |
| **SFCU** | Web browser (instant) | `https://e.sfcu.org/sfcuonline/uux.aspx#/account/<ACCOUNT_ID>` | `AccountHistory.csv` |
| **American Express** | Web browser (instant) | `https://global.americanexpress.com/activity/search` | `activity.csv` |
| **Société Générale** | Web browser (instant) | `https://particuliers.sg.fr` | `sg.csv` (`;` CSV) |
| **Amazon** | Web archive (email `.zip`) | `https://www.amazon.com/hz/privacy-central/data-requests/preview.html` | `Your_Orders.zip` (`Order History.csv`, `Digital Content Orders.csv`) |
| **Spotify** | Web archive (email `.zip`) | `https://www.spotify.com/account/privacy` | `.zip` (`Streaming_History_Audio_*.json`) |
| **Twitter / X** | Web archive (delayed `.zip`) | `https://x.com/settings/download_your_data` | `.zip` (`data/tweets.js`, `data/note-tweet.js`) |

---

## Health

### Cronometer
* **Mode**: Direct web download (desktop/web browser required)
* **Steps**:
  1. Navigate to `https://cronometer.com/#account` (ask the user to sign in if needed).
  2. Scroll to the **Account Data** section and click the **Export Data** button.
  3. In the **Export Data** modal:
     * Set the date range dropdown to **All Time** (or the desired date range).
     * Under **Daily Nutrition**, check **Include diary group rows**, then click **Export Daily Nutrition** (downloads `dailysummary.csv`).
  4. Click **Export Data** again, **re-select All Time** in the date range dropdown (Cronometer resets it each time the modal closes), and click the other export buttons — specifically **Export Food & Recipe Entries** (downloads `servings.csv`; optionally also click **Export Exercises**, **Export Biometrics**, and **Export Notes** for backup).

### Withings
* **Mode**: Asynchronous web archive (emails a `.zip` download link)
* **Steps**:
  1. Navigate to `https://account.withings.com/export/my_data?selecteduser=<USER_ID>` (replace `<USER_ID>` with the target Withings user ID, or start at `https://account.withings.com/export/user_select` to select the user profile and be redirected there).
  2. Click **Download my data** to trigger archive generation.
  3. Withings emails a link to a `.zip` archive once ready. Download the `.zip` and import it directly in `#/import` or via `node life.js import <db_path> <withings.zip>` without needing to unzip first (`raw_bed_sleep-state.csv` and `raw_tracker_sleep-state.csv` are imported automatically for Timeline sleep hypnograms, while unimported `raw_*.csv` / `signal.csv` waveform streams and account metadata files are skipped).

### Dive Logs (Generic CSV Mapper)
* **Mode**: Custom spreadsheet paste or CSV export (uses the generic CSV mapper targeting `dives`)
* **Steps**:
  1. Open the user's dive log spreadsheet (e.g., in Google Sheets).
  2. Either select all rows (`Ctrl+A` / `⌘A`), copy (`Ctrl+C` / `⌘C`), and paste (`Ctrl+V` / `⌘V`) directly into `#/import` (which opens the **Custom CSV Column Mapper** pre-selected to `Scuba Dives — Dive Log`), or export as CSV (**File** > **Download** > **Comma Separated Values (.csv)**) and click **Map Custom CSV…** (or run `node life.js import <db_path> <dives.csv> --table dives --source divelog`).

---

## Location

### Google Timeline
* **Mode**: Phone-only manual export (with the new on-device Google Timeline, Timeline history is stored on the phone and can no longer be exported from Google Takeout on the web)
* **Steps**:
  1. Ask the user to export the file from their phone:
     * **Android**: Open the phone's **Settings** > **Location** > **Location Services** > **Timeline** > **Export timeline data**.
     * *(iOS Google Maps)*: Open **Google Maps** > tap profile picture > **Your Timeline** > **⋯** > **Location & privacy settings** > **Export Timeline data**.
  2. Save the generated `Timeline.json` file and transfer it to the computer (e.g., via USB, Quick Share, Google Drive, or local share) for import.

---

## Calendar

### Google Calendar
* **Mode**: Direct web download
* **Steps**:
  1. Navigate to `https://calendar.google.com/calendar/r/settings/export` (or open `https://calendar.google.com` > **Settings (gear icon)** > **Settings** > **Import & export**).
  2. Under **Export**, click **Export** to download a `.zip` archive containing `.ics` files for all of the user's calendars.
     * *Single-calendar alternative*: In the left sidebar under **My calendars**, click **⋮** next to a calendar > **Settings and sharing** > **Export calendar**.

---

## Energy & Water

### PG&E (Pacific Gas and Electric)
* **Mode**: Direct web download (Green Button CSV)
* **Steps**:
  1. Navigate directly to `https://myaccount.pge.com/myaccount/apex/myAcct_VF_GreenButton` (pause for the user to sign in if prompted).
  2. Click **Download Your Data**.
  3. Select **"Export usage for a range of days"**, choose the start and end dates, ensure **CSV** is selected (not XML), and click **Export**.
  4. If the account has both **Electric** and **Natural Gas** services, export the CSV for each service.

### Tesla (Solar / Powerwall / Vehicle Charging)
* **Mode**: Mobile app export
* **Steps**:
  1. Ask the user to open the **Tesla** mobile app and go to the **Energy** view.
  2. Open the energy graph, set the period view to **Month** (Monthly), and tap the download/share icon (or **⋯** > **Download My Data**) in the top-right corner.
  3. Tap **Download** (repeating per month as needed) and transfer the exported CSV file(s) to the computer. *(Because Tesla CSVs omit property address metadata, Life prompts you to choose an existing property address or enter a new one during import; for non-interactive CLI imports, pass `--location "<address or site>"`.)*

### Flume Water
* **Mode**: Direct web download
* **Steps**:
  1. Navigate directly to the dashboard with the target ISO-8601 date range in the URL query string:
     `https://portal.flumewater.com/dashboard?since=<START_ISO>&until=<END_ISO>&scale=month`
     *(e.g., `since=2025-01-01T00:00:00.000-08:00&until=2025-12-31T23:59:59.999-08:00&scale=month`; pause for the user to sign in if prompted).*
  2. Once the usage chart loads for that range, click the **⋮** (three vertical dots) menu on the right side of the chart and click **CSV**.

---

## Finance

### SFCU (Stanford Federal Credit Union)
* **Mode**: Direct web download
* **Steps**:
  1. Navigate to `https://e.sfcu.org/sfcuonline/uux.aspx#/account/<ACCOUNT_ID>` (replace `<ACCOUNT_ID>` with the target account ID, or sign in at `https://e.sfcu.org/sfcuonline/uux.aspx` and click the target Checking/Savings account; pause for any 2FA prompt).
  2. Set the transaction date filter to the desired range, click **Export** / **Download**, select **CSV** (`AccountHistory.csv`), and repeat for any additional accounts.

### American Express (Amex)
* **Mode**: Direct web download
* **Steps**:
  1. Navigate to `https://global.americanexpress.com/activity/search` (pause for the user to sign in or complete 2FA if prompted).
  2. Select the target card (if the login manages multiple Amex card accounts) and set the **Custom Date Range** (or desired statement range).
  3. Click **Search**, then click the **Download** button/icon above the transactions table.
  4. Select **CSV**, check **Include all additional transaction details** (so `Extended Details`, `Reference`, `Category`, and `Account #` are included), and click **Download** (downloads `activity.csv`).

### Société Générale (SG)
* **Mode**: Direct web download
* **Steps**:
  1. Navigate to `https://particuliers.sg.fr` (pause for the user to sign in with their Code Client, secret keypad, and Sécurité Pass confirmation).
  2. Open **Comptes** and select the target account.
  3. Click **Télécharger** / **Exporter les opérations**, select the desired date range, choose **CSV (`;` / Excel)**, and download the `.csv` file.

### Amazon (Your Orders)
* **Mode**: Asynchronous web archive (emails verification link, then `.zip` download link)
* **Steps**:
  1. Navigate to `https://www.amazon.com/hz/privacy-central/data-requests/preview.html` (**Account & Lists** > **Request Your Data**; pause for the user to sign in or complete 2FA if prompted).
  2. In the **Select the data you want to receive** dropdown, select **Your Orders** and click **Submit Request**.
  3. Ask the user to click the confirmation link Amazon emails them to approve the export request.
  4. Once Amazon emails notification that the archive is ready, open the link to download `Your_Orders.zip` and import it directly in `#/import` or via `node life.js import <db_path> Your_Orders.zip --skip-unchanged --backup` without needing to unzip first.

---

## Music & Audio

### Spotify
* **Mode**: Asynchronous web archive (emails confirmation, then `.zip` download link)
* **Steps**:
  1. Navigate to `https://www.spotify.com/account/privacy`.
  2. Scroll down to **Download your data**.
  3. Check **Extended streaming history** (recommended for full lifetime `Streaming_History_Audio_*.json` files; checking **Account data** exports only the past year's `StreamingHistory_music_*.json`).
  4. Click **Request data**.
  5. Remind the user to click the confirmation link Spotify emails them; once Spotify sends the ready notification, return to `https://www.spotify.com/account/privacy` (or follow the email link) to download `my_spotify_data.zip`.

---

## Social

### Twitter / X
* **Mode**: Asynchronous web archive (delayed `.zip` download — typically 24 hours or longer)
* **Steps**:
  1. Navigate to `https://x.com/settings/download_your_data` (**Settings** > **Your account** > **Download an archive of your data**).
  2. Pause for the user to sign in or complete password / verification-code confirmation if prompted.
  3. Under **X data**, click **Request archive** (the button changes to **Requesting archive** with *"We received your request. To protect your account, it can take 24 hours or longer for your data to be ready."*).
  4. Once X sends an in-app notification / email that the archive is ready, return to `https://x.com/settings/download_your_data` to download the `.zip` archive and import it directly in `#/import` or via `node life.js import <db_path> <twitter-archive.zip>`.
