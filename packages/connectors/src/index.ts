/**
 * Built-in DOM-free connector registry. Connectors declare authentication
 * strategies and typed DataStream fetchers — completely separate from UI widgets.
 */
import { registerConnector } from '@panodash/widget-sdk/registry';
import { githubConnector } from './github';
import { gitlabConnector } from './gitlab';
import { codecovConnector } from './codecov';
import { linearConnector } from './linear';
import { googleSheetsConnector } from './googleSheets';
import { googleAnalyticsConnector } from './googleAnalytics';
import { googleSearchConsoleConnector } from './googleSearchConsole';
import { googleCalendarConnector } from './googleCalendar';
import { gmailConnector } from './gmail';
import { youtubeConnector } from './youtube';
import { googleAdsConnector } from './googleAds';
import { googlePlayConnector } from './googlePlay';
import { ouraConnector } from './oura';
import { fitbitConnector } from './fitbit';
import { whoopConnector } from './whoop';
import { withingsConnector } from './withings';
import { restApiConnector } from './restApi';
import { rssConnector } from './rss';
import { openMeteoConnector } from './openMeteo';
import { manualConnector } from './manual';

let registered = false;

export function registerBuiltins(): void {
  if (registered) return;
  registered = true;
  registerConnector(githubConnector);
  registerConnector(gitlabConnector);
  registerConnector(codecovConnector);
  registerConnector(linearConnector);
  registerConnector(googleSheetsConnector);
  registerConnector(googleAnalyticsConnector);
  registerConnector(googleSearchConsoleConnector);
  registerConnector(googleCalendarConnector);
  registerConnector(gmailConnector);
  registerConnector(youtubeConnector);
  registerConnector(googleAdsConnector);
  registerConnector(googlePlayConnector);
  registerConnector(ouraConnector);
  registerConnector(fitbitConnector);
  registerConnector(whoopConnector);
  registerConnector(withingsConnector);
  registerConnector(restApiConnector);
  registerConnector(rssConnector);
  registerConnector(openMeteoConnector);
  registerConnector(manualConnector);
}

export {
  githubConnector,
  gitlabConnector,
  codecovConnector,
  linearConnector,
  googleSheetsConnector,
  googleAnalyticsConnector,
  googleSearchConsoleConnector,
  googleCalendarConnector,
  gmailConnector,
  youtubeConnector,
  googleAdsConnector,
  googlePlayConnector,
  ouraConnector,
  fitbitConnector,
  whoopConnector,
  withingsConnector,
  restApiConnector,
  rssConnector,
  openMeteoConnector,
  manualConnector,
};
export { GOOGLE_GROUP } from './googleShared';
