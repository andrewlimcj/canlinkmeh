import fs from 'node:fs';
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const worker = fs.readFileSync(new URL('../worker-d1-league.js', import.meta.url), 'utf8');
const fail = (m) => { throw new Error(m); };
const count = (needle) => html.split(needle).length - 1;

// Concise final copy, illustration labels, no puzzle pair in the popup.
const popup = html.slice(html.indexOf('id="leaguePointsPrompt"'), html.indexOf('</section>', html.indexOf('id="leaguePointsPrompt"')));
for (const s of ['Earn league points today', 'Today&rsquo;s puzzle is waiting &mdash; play to earn your league points.', 'Play now', 'Not today', 'POINTS', 'league-points-trophy']) {
  if (!popup.includes(s)) fail('popup missing: ' + s);
}
if (/0 PTS|Skip it and you get|skipping today earns 0/.test(popup)) fail('popup must not show the old 0-points copy or illustration pill');
if (/Science Centre Singapore|Under One Roof/.test(popup)) fail('popup must not show today\'s pair');

// One coordinator decides between the two Home popups; points first.
if (count('maybeShowHomeLeaguePopup()') !== 2) fail('coordinator must have one call site plus definition');
const coord = html.slice(html.indexOf('function maybeShowHomeLeaguePopup()'), html.indexOf('function leagueInviteMap()'));
for (const s of ['l.status === "active"', 'DAILY.date === today', '!official', '!finishedToday',
                 'showLeaguePointsPrompt();',
                 'if (sg && !sg.joined) showSgHomeJoinPrompt();', 'if (!mine) return;']) {
  if (!coord.includes(s)) fail('coordinator missing: ' + s);
}
if (!(coord.indexOf('showLeaguePointsPrompt();') < coord.indexOf('showSgHomeJoinPrompt();'))) fail('points popup must take priority');

// No per-day suppression: dismissal only closes that instance (event each time),
// so the popup returns on the next Home load until today's daily is finished.
const block = html.slice(html.indexOf('function dismissLeaguePointsPrompt()'), html.indexOf('function homeLeaguePopupEligible()'));
if (html.includes('LEAGUE_POINTS_POPUP_DISMISSED_KEY')) fail('per-day dismissal flag must be gone');
if (coord.includes('leagueStoreGet')) fail('coordinator must not gate on a stored dismissal');
if (!block.includes('trackEvent("league_points_popup_dismissed")')) fail('dismiss event missing');
if (!block.includes('playDailyRace()')) fail('Play now must start today\'s daily');
for (const s of ['pointsEl.addEventListener("click"', 'e.target === pointsEl', 'e.key === "Escape"',
                 '$("leaguePointsNotToday")', '$("leaguePointsDismiss")']) {
  if (!html.includes(s)) fail('dismissal wiring missing: ' + s);
}

// Funnel preserved: still one home_view site; worker accepts + classifies new event.
if (count('trackEvent("home_view"') !== 1) fail('home_view must have exactly one call site');
if (!worker.includes('"league_points_popup_dismissed"')) fail('worker must accept league_points_popup_dismissed');
if (!worker.includes("e.event IN ('sg_home_popup_dismissed','league_points_popup_dismissed')")) fail('started-nothing must classify Home popup dismissals');
if (!html.includes('Dismissed Home popup')) fail('admin label must cover both Home popups');
console.log('Screen 51 popup checks passed: concise copy, one-popup coordinator, reappears every Home load, funnel preserved.');
