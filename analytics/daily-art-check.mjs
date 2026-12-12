import fs from 'node:fs';
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const fail = (m) => { throw new Error(m); };
const count = (needle) => html.split(needle).length - 1;

// Optional themed banner on both daily-card faces, decorative only.
for (const id of ['dailyArt', 'dailyArtImg', 'dailyFlipArt', 'dailyFlipArtImg']) {
  if (!html.includes(`id="${id}"`)) fail('missing #' + id);
}
if (count('class="daily-art is-loading"') !== 2) fail('skeleton must be in initial HTML on both faces');
if (count('class="daily-art"') !== 0) fail('daily art must appear on front and Flip faces');
if (!html.includes('.flip-back .daily-art img { transform: scaleX(-1); }')) fail('Flip art must mirror');
if (count('daily-art-skel skel-block') !== 2) fail('both faces must carry the shared league skeleton block');
if (!html.includes('.skel-bar, .skel-dot, .skel-pill, .skel-block { background: linear-gradient(100deg, var(--surface-2) 35%, #fff8e8 50%, var(--surface-2) 65%); background-size: 220% 100%; animation: league-skel-shimmer 1.35s ease-in-out infinite; }')) fail('league skeleton shimmer style must stay exact');
if (!html.includes('.daily-art.is-loading, .daily-art.is-loaded { grid-template-rows: 1fr; margin: -20px -18px 16px; }')) fail('daily art area must be reserved while loading');
if (!html.includes('.daily-art.is-loading .daily-art-skel { opacity: 1; transition: none; }')) fail('skeleton must show immediately while loading');
if (!html.includes('DAILY_ART_SKEL_MIN_MS = 650')) fail('skeleton needs a brief minimum visible time');
if (!html.includes('revealDailyArt(wrap, entry)')) fail('reveal must go through the min-visible hold');
if (!html.includes('.daily-art.is-loaded .daily-art-skel { opacity: 0; }')) fail('skeleton must fade out once art loads');
if (!html.includes('background: linear-gradient(100deg, #e3d9bf 35%, #fffdf2 50%, #e3d9bf 65%);')) fail('daily skeleton needs visible contrast on beige');
if (!html.includes('position: absolute; inset: 0; z-index: 2; opacity: 0;')) fail('skeleton must sit opaque above art');
if (!html.includes('position: relative; z-index: 1;')) fail('art must sit below skeleton');
if (!html.includes('.daily-art.is-loaded img { opacity: 1; }')) fail('art must be fully opaque under fading skeleton');
if (html.includes('translateY(12px) scale(1.05)')) fail('old slide/scale entrance must be gone');
if (!html.includes('.daily-art, .daily-art img, .daily-art-skel { transition: none; }')) fail('daily art must respect reduced motion');
if (!html.includes('aspect-ratio: 3 / 1')) fail('banner must keep 3:1 crop');
if (!html.includes('object-fit: cover')) fail('banner must cover-crop');

// Convention-based source, shown only on load, plain card otherwise.
const fn = html.slice(html.indexOf('function paintDailyArt(entry)'), html.indexOf('/* Make an entry the live daily'));
for (const s of ['"assets/daily-art-" + entry.date + ".js"', 'CANLINKMEH_DAILY_ART',
                 'script.onerror', 'img.onload', 'img.onerror',
                 'classList.remove("is-loaded")',
                 'setDailyArtLoading(true)', 'setDailyArtLoading(false)']) {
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
if (!html.includes('requestAnimationFrame(function () { requestAnimationFrame(apply); });')) fail('reveal must double-rAF');
if (!html.includes('wrap.dataset.revealPending')) fail('reveal must be deduped');
console.log('Daily art checks passed: convention source, load-only display, mirrored Flip, league-skeleton loading, reduced-motion safe, funnel preserved, art ' + Math.round(art.length / 1024) + 'KB.');
