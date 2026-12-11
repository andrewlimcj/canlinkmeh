import fs from 'node:fs';
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const fail = (m) => { throw new Error(m); };
const count = (needle) => html.split(needle).length - 1;
// Exactly one home_view emission site; Screen 49 render must not emit.
if (count('trackEvent("home_view"') !== 1) fail('home_view must have exactly one call site');
const refresh = html.slice(html.indexOf('function refreshHomeView()'), html.indexOf('function refreshDailyBest()'));
if (/trackEvent|fetch\(|funnelNewJourney|funnelSessionFor|sessionStorage/.test(refresh)) fail('refreshHomeView must not touch funnel analytics');
// home_view still fires in show("home") before the view render, preserving timing/count.
const showHome = html.slice(html.indexOf('if (screen === "home")'), html.indexOf('playScreen.classList.remove'));
if (!(showHome.indexOf('trackEvent("home_view"') < showHome.indexOf('refreshHomeView()'))) fail('home_view order changed');
// Journey minting/dedupe rules unchanged.
for (const s of ['if (funnelJourney && funnelJourney.stage === "home") return null;', 'return funnelNewJourney("home");', 'funnelJourney.stage = "playing"']) {
  if (!html.includes(s)) fail('journey rule missing: ' + s);
}
// Event inventory preserved (play/tutorial/league/share/outcomes/admin inputs).
for (const e of ['home_view','home_exit','play_start','first_click','second_click','finish','tutorial_start','tutorial_finish','flip_unlock','flip_play','hint_used','restart','share_click','league_join','league_create','invite_share','ranking_view','league_board_view','sg_home_popup_dismissed','emoji_change']) {
  if (!html.includes(`trackEvent("${e}"`)) fail('event missing: ' + e);
}
// Quiet tutorial uses same startRace(TUTORIAL) path as highlighted tutorial.
if (count('startRace(TUTORIAL)') < 2) fail('tutorial start paths changed');
// Third view (tutorial done, no scored daily): flag, labels, order, replay link.
for (const s of ['canlinkmeh:tutorial-completed:v1','markTutorialCompleted()','is-tutorial-done','Tutorial done','Daily not played','Streak starts today','Tutorial completed','[status, dailyScene, quiet, intro, leagueCard, tutorial, historyCard]','historyCard.hidden = !existing','tutorial.hidden = existing || tutorialDone']) {
  if (!html.includes(s)) fail('third view missing: ' + s);
}
if (count('markTutorialCompleted(); }') !== 1) fail('tutorial completion must be marked once, in winRace');
// Replay link only in tutorial-done view; existing players get none.
if (!html.includes('quiet.hidden = !tutorialDone')) fail('quiet tutorial must show only in tutorial-done view');
if (html.includes('Replay the tutorial')) fail('existing-player replay link must be removed');
console.log('Screen 49 funnel checks passed: one home_view site, render emits nothing, journey rules and event inventory preserved.');
