import { chromium } from 'playwright-core';

export function launchBotBrowser(profile, { channel, headless }) {
  return chromium.launchPersistentContext(profile, {
    channel,
    headless,
    viewport: headless ? { width: 1440, height: 900 } : null,
    handleSIGINT: false,
  });
}
