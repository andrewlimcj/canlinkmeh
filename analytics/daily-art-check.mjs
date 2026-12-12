import fs from 'node:fs';
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const fail = (m) => { throw new Error(m); };
const count = (needle) => html.split(needle).length - 1;

// Optional themed banner on both daily-card faces, decorative only.
for (const id of ['dailyArt', 'dailyArtImg', 'dailyFlipArt', 'dailyFlipArtImg']) {
  if (!html.includes(`id="${id}"`)) fail('missing #' + id);
}
if (count('class="daily-art"') !== 2) fail('daily art must appear on front and Flip faces');
if (!html.includes('.flip-back .daily-art img { transform: scaleX(-1); }')) fail('Flip art must mirror');
if (!html.includes('aspect-ratio: 3 / 1')) fail('banner must keep 3:1 crop');
if (!html.includes('object-fit: cover')) fail('banner must cover-crop');

// Convention-based source, shown only on load, plain card otherwise.
const fn = html.slice(html.indexOf('function paintDailyArt(entry)'), html.indexOf('/* Make an entry the live daily'));
for (const s of ['"assets/daily-art-" + entry.date + ".js"', 'CANLINKMEH_DAILY_ART',
                 'script.onerror', 'img.onload', 'img.onerror',
                 'classList.remove("is-loaded")', 'classList.add("is-loaded")']) {
  if (!fn.includes(s)) fail('refreshDailyArt missing: ' + s);
}
if (fn.includes('trackEvent')) fail('daily art must not emit funnel events');
if (count('refreshDailyArt(entry);') !== 1) fail('refreshDailyArt must be called once from applyPuzzle');
if (count('trackEvent("home_view"') !== 1) fail('home_view must keep exactly one call site');

// Today's art file exists and carries a real WebP data URI.
const artJs = fs.readFileSync(new URL('../assets/daily-art-2026-12-12.js', import.meta.url), 'utf8');
const m = artJs.match(/CANLINKMEH_DAILY_ART\["2026-12-12"\] = "data:image\/webp;base64,([A-Za-z0-9+/=]+)"/);
if (!m) fail('daily art data URI missing');
const art = Buffer.from(m[1], 'base64');
if (art.subarray(0, 4).toString() !== 'RIFF' || art.subarray(8, 12).toString() !== 'WEBP') fail('daily art is not WebP');
if (art.length > 120 * 1024) fail('daily art too large: ' + art.length);
console.log('Daily art checks passed: convention source, load-only display, mirrored Flip, funnel preserved, art ' + Math.round(art.length / 1024) + 'KB.');
