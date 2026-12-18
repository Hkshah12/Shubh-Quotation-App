/* Guard against the failure that produced a permanent "Connecting..." button.
 *
 * Browsers cache app.js and cloud.js independently (GitHub Pages sends
 * max-age=600 on each), so a plain refresh could load a new app.js against a
 * cached old cloud.js. The script tags therefore carry ?v=<APP_VERSION>, which
 * moves every file together. If a version bump misses index.html that
 * protection lapses silently, so fail loudly here instead.
 *
 * Run: node tools/check_version.js
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const appv = (read('app.js').match(/APP_VERSION = '([^']+)'/) || [])[1];
const cache = (read('sw.js').match(/CACHE = 'shubh-quote-([^']+)'/) || [])[1];
const html = read('index.html');
const STAMPED = ['firebase-config.js', 'clientdata.js', 'quotedoc.js', 'cloud.js', 'app.js'];

let bad = 0;
if (!appv) { console.error('could not read APP_VERSION from app.js'); bad++; }
if (cache !== appv) {
  console.error(`sw.js CACHE is "${cache}" but APP_VERSION is "${appv}" - bump both`);
  bad++;
}
const missing = STAMPED.filter(f => !html.includes(`${f}?v=${appv}`));
if (missing.length) {
  console.error(`index.html is missing ?v=${appv} on: ${missing.join(', ')}`);
  bad++;
}
if (bad) { process.exitCode = 1; } else { console.log(`version stamp OK (${appv})`); }
