# Vendored Browser Dependencies

Life Dashboard vendors its four browser runtime libraries directly under `vendor/` so the application runs offline with zero build step and zero npm supply-chain churn over decades.

| File | Library & Version | License | SHA-256 |
| :--- | :--- | :--- | :--- |
| `chart.js` | Chart.js `4.4.1` (`esm.sh` bundle) | MIT | `9b4e0c50aa54446322656aadedcd81a88de40dbfe7337affb6202200be0fdc22` |
| `jszip.js` | JSZip ESM shim (`./jszip.min.js`) | MIT / GPLv3 | `e67d0e69075ad64b1da9eb0104b5b0fcf74efd863b85bf552825c5276b8e6d4b` |
| `jszip.min.js` | JSZip `3.10.1` | MIT / GPLv3 | `acc7e41455a80765b5fd9c7ee1b8078a6d160bbbca455aeae854de65c947d59e` |
| `leaflet.css` | Leaflet `1.9.4` stylesheet | BSD-2-Clause | `337bfca5cabd03b39815b2700febe2b3b7edf55921c59cd49f88ecb328212303` |
| `leaflet.js` | Leaflet `1.9.4` ESM bundle | BSD-2-Clause | `2ba9f0567c494ccb174474def98ff61aaf0cc8165cbdc05b4bae4cfa35823017` |
| `sql-wasm.js` | sql.js loader (SQLite `3.39.3`) | MIT | `2ef9c614e826f1e6fee7d6b8ed6a42676ac2c296fc47fdb7b9ac59699b992ba5` |
| `sql-wasm.wasm` | sql.js WebAssembly binary (SQLite `3.39.3`) | MIT | `18fc45ef410e6015296dad9fa775684c96e71e7007b99f2d87799a18a354e750` |
