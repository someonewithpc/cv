import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { defineConfig, devices } from '@playwright/test';

import type { PaceOptions } from './e2e/support/timeScale';

const PORT = 4310;

// Playwright's own downloaded Chromium build doesn't run on NixOS (no FHS-compatible
// dynamic libs outside a nix-shell/`--with-deps` apt install, neither of which applies
// here). The system already has a working, nix-packaged Chrome — point at that instead
// of downloading a browser Playwright can't launch.
export function systemChrome(): string {
  for (const name of ['google-chrome-stable', 'google-chrome', 'chromium']) {
    try {
      return execFileSync('which', [name], { encoding: 'utf8' }).trim();
    } catch {
      continue;
    }
  }
  throw new Error(
    'No system Chrome/Chromium found on PATH. Playwright\'s own downloaded build does not ' +
      'run on NixOS — install one (e.g. via the system/home-manager config) rather than ' +
      '`playwright install --with-deps`.',
  );
}

// Firefox runs through Playwright's WebDriver BiDi channel against the system build, which
// needs no browser download. Only the firefox-noscript-*.spec.ts files run there, and only on a
// machine with a Firefox on PATH. The project turns script off with Firefox's own pref, since
// the context's javaScriptEnabled over BiDi leaves (scripting: none) false and <noscript>
// unparsed. With the pref off, page.evaluate and the mouse still work, but locator actions,
// screenshots and document.fonts.ready never settle, so those specs keep to the first two and
// the project takes no failure screenshots.
function systemFirefox(): string | undefined {
  try {
    return execFileSync('which', ['firefox'], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}
const FIREFOX = systemFirefox();
const FIREFOX_SPECS = /\/e2e\/firefox-noscript-[^/]*\.spec\.ts$/;

// Playwright's own Firefox build speaks Juggler, so javaScriptEnabled, emulateMedia, locators and
// screenshots all work there, unlike the system Firefox above. `npx playwright install firefox`
// puts it in the browsers path. On NixOS that download does not run, but nixpkgs'
// playwright-driver.browsers does, so a build of the revision this Playwright expects is looked
// for in the store too. Without either the project is left out.
function playwrightFirefox(): string | undefined {
  const core = dirname(createRequire(import.meta.url).resolve('playwright-core/package.json'));
  const { browsers } = JSON.parse(readFileSync(join(core, 'browsers.json'), 'utf8')) as { browsers: { name: string; revision: string }[] };
  const revision = browsers.find((browser) => browser.name === 'firefox')?.revision;
  const binary = (root: string) => join(root, `firefox-${revision}`, 'firefox', 'firefox');
  const own = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(binary(own))) return binary(own);
  if (!existsSync('/nix/store')) return undefined;
  return readdirSync('/nix/store')
    .filter((name) => name.endsWith('-playwright-browsers'))
    .map((name) => binary(join('/nix/store', name)))
    .find((path) => existsSync(path));
}
const PLAYWRIGHT_FIREFOX = playwrightFirefox();

// A missing Firefox drops its project without a word, and the suite reports green with less
// coverage. Workers load this file too, so only the runner process says so.
function warnMissing(project: string, found: string | undefined, how: string) {
  if (found || process.env.TEST_WORKER_INDEX !== undefined) return;
  console.warn(`[playwright] The "${project}" project is skipped: ${how}.`);
}
warnMissing('firefox-noscript', FIREFOX, 'no firefox on PATH');
warnMissing('firefox', PLAYWRIGHT_FIREFOX, 'no Playwright Firefox build found, run `npx playwright install firefox`');
// The no-script and layout specs worth a second engine. FF1's chain line is checked here; FF3
// and FF4 stay in firefox-noscript above. Tests that need the DevTools protocol or WebGL skip
// themselves in Firefox, and the ones it fails today are marked fixme there.
const PLAYWRIGHT_FIREFOX_SPECS = [
  'noscript-handling.spec.ts',
  'noscript-dedupe.spec.ts',
  'callout-frame-dashes.spec.ts',
  'content-width.spec.ts',
  'sheet-contain.spec.ts',
  'title-block-overlap.spec.ts',
  'title-block-overflow.spec.ts',
  'section-breakpoints.spec.ts',
];

export default defineConfig<PaceOptions>({
  testDir: './e2e',
  timeout: 60_000,
  fullyParallel: true,
  // Every test here drives a real WebGL/React/Vue-heavy page (Three.js scenes, foldDrag
  // swipes with real waits). Chrome is not on software rendering here, whatever an earlier
  // version of this comment claimed: WebGL reports "ANGLE (AMD, Vulkan 1.4.354 (AMD Radeon
  // RX 7900 XTX (RADV NAVI31)), radv)", the box's own card. A worker still costs about a
  // core, and several specs measure the page's own frame timing (paper-stack-fold's 400 ms
  // dog-ear, flip-hint-arrow's settle), so once the browsers crowd each other out the page
  // really is slower and those specs fail on the product, not on a sloppy assertion.
  // Measured on the 32-core host against one prebuilt preview, nothing else running:
  //    4 workers  7.9 min, clean
  //    6 workers  5.5 min, clean twice
  //    8 workers  4.4 min, clean in five of six runs, the sixth losing the dog-ear budget
  //   16 workers  3.4 min, six to eight failures, five of them the same specs both runs
  // Four shards of four workers is the same sixteen browsers and slower again at 4.4 min,
  // since a static split idles the last shard while the others are still going. Sharding
  // buys nothing on one host; it is for spreading a suite over several.
  // On a box shared with other work, drop back to 4.
  workers: 8,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['html', { open: 'never' }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    // There is no CI and no local retry, so on-first-retry never records; a run that wants a
    // trace for its failures asks with E2E_TRACE=1, since recording slows the timing specs.
    trace: process.env.E2E_TRACE ? 'retain-on-failure' : 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      // The walkthrough specs watch their demos at up to four times real speed. The
      // hand-over tests (tagged @handover) run here a second time at half speed, where a
      // takeover is likelier to land in the middle of a walkthrough step. Listed first so
      // these long runs start first rather than holding the suite up at the end.
      name: 'slow-walkthroughs',
      grep: /@handover/,
      timeout: 120_000,
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: { executablePath: systemChrome() },
        slowWalkthroughs: true,
      },
    },
    {
      name: 'chromium',
      testIgnore: FIREFOX_SPECS,
      grepInvert: /@serial/,
      teardown: 'serial',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: { executablePath: systemChrome() },
      },
    },
    {
      // Tests that sample every frame of a page turn (tagged @serial). As the teardown of
      // chromium this project starts once every other test has finished, and its one file
      // runs in one worker, so nothing starves the sampler and a failure in one test does
      // not skip the next.
      name: 'serial',
      grep: /@serial/,
      fullyParallel: false,
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: { executablePath: systemChrome() },
      },
    },
    ...(FIREFOX
      ? [
          {
            name: 'firefox-noscript',
            testMatch: FIREFOX_SPECS,
            use: {
              browserName: 'firefox' as const,
              channel: 'moz-firefox',
              // Firefox 162 made headless scrollbars overlay ones. firefox-noscript-row.spec.ts checks
              // the row makes room for a scrollbar that takes space.
              launchOptions: { executablePath: FIREFOX, firefoxUserPrefs: { 'javascript.enabled': false, 'ui.useOverlayScrollbars': 0 } },
              screenshot: 'off' as const,
              trace: 'off' as const,
            },
          },
        ]
      : []),
    ...(PLAYWRIGHT_FIREFOX
      ? [
          {
            name: 'firefox',
            testMatch: PLAYWRIGHT_FIREFOX_SPECS,
            use: {
              ...devices['Desktop Firefox'],
              launchOptions: { executablePath: PLAYWRIGHT_FIREFOX },
            },
          },
        ]
      : []),
  ],
  webServer: {
    // Tests run against a real production build, not `astro dev` — the dev server has its
    // own script-serving quirks (see the "dev-server-drops-demo-scripts" memory) unrelated
    // to what actually ships.
    // `npm run deploy` builds first and sets E2E_PREBUILT, so the suite serves that dist and
    // never an older preview already on the port.
    command: process.env.E2E_PREBUILT
      ? `npm run preview -- --port ${PORT}`
      : `npm run build && npm run preview -- --port ${PORT}`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI && !process.env.E2E_PREBUILT,
    timeout: 120_000,
    env: {
      // `astro preview` auto-detects a coding-agent environment (e.g. this one) and
      // silently backgrounds itself, which looks to Playwright like the launching process
      // exiting early. This is Astro's own escape hatch back to a normal foreground
      // server — see node_modules/astro/dist/cli/preview/index.js.
      ASTRO_PREVIEW_BACKGROUND: '1',
    },
  },
});
