'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { remote } = require('webdriverio');
const { A11yCoreBuilder, EngineError, getScanGaps, formatFailures } = require('../src/index.js');

// How .frames(true) reads frames as core does needs binding-base's frames
// helpers and a core that takes engineOptions.embeddedAriaHidden.
const FRAME_POLICY = (() => {
  if (typeof require('@surea11y/binding-base').readFrameElement !== 'function') {
    return 'needs a binding-base with the frames helpers';
  }
  try {
    require('@surea11y/core/testing').runa11yCoreOnHtml('<p>x</p>', {
      engineOptions: { embeddedAriaHidden: true, strictOptions: true },
      runOnly: ['img-alt-present']
    });
    return false;
  } catch {
    return 'needs a core that takes embeddedAriaHidden';
  }
})();

// WebdriverIO sessions are heavier to spin up than a puppeteer.launch()
// (each starts a real chromedriver process), so -- unlike the sibling
// Puppeteer/Playwright suites, which launch a fresh browser per test -- this
// suite shares ONE headless-Chrome session for the whole file and navigates
// per test with browser.url(). node:test runs the tests in a single file
// sequentially, and every test that touches frames leaves the browser back
// at the top-level context (analyze() switches to null on the way out), so a
// shared session is safe here. The four validation-only
// tests below construct a builder with a fake browser and need no session.
const CAPS = {
  logLevel: 'error',
  capabilities: {
    browserName: 'chrome',
    // Force the classic WebDriver protocol rather than WebdriverIO v9's
    // default BiDi one. A long-lived session issuing many execute() calls
    // over BiDi degraded catastrophically here (scan latency climbing from
    // ~2s into the minutes, then "Couldn't resolve command" drops); classic
    // holds a steady ~150ms/scan with no degradation, and every operation
    // this binding needs (execute, $, $$, switchFrame) is fully supported on
    // it.
    'wdio:enforceWebDriverClassic': true,
    'goog:chromeOptions': { args: ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] }
  }
};

let browser;
test.before(async () => { browser = await remote(CAPS); });
test.after(async () => { if (browser) await browser.deleteSession(); });

// Wait for a page's expected sub-frames to be present (and, for network
// frames like example.org, given a brief moment to load) before scanning --
// the WebdriverIO equivalent of the sibling suites' page.waitForNetworkIdle().
async function waitForFrames(count, settleMs = 0) {
  await browser
    .waitUntil(async () => (await browser.$$('iframe')).length >= count, { timeout: 8000, interval: 50 })
    .catch(() => {});
  if (settleMs) await browser.pause(settleMs);
}

// Shared across the customRules tests below -- reported outcome depends on
// whether ctx.document has a .my-widget element. runInPage must be a
// function-source STRING, not a live function -- engineOptions crosses a
// browser.execute() serialization boundary that can't carry a live Function
// reference.
const MY_ORG_CUSTOM_RULE = {
  id: 'my-org-custom-rule',
  meta: { title: 'My custom rule', tags: ['custom'], defaultSeverity: 'serious' },
  runInPage: (function (ctx) {
    const el = ctx.document.querySelector('.my-widget');
    return el ? { outcome: 'fail', occurrences: [{ __node: el }] } : { outcome: 'notApplicable', occurrences: [] };
  }).toString()
};

// Same rule, but as a real, LIVE function -- used to prove
// .withCustomRules() converts it to a source string itself, unlike the raw
// .options({ customRules }) passthrough above, which requires the caller to
// call .toString() themselves.
const MY_ORG_CUSTOM_RULE_LIVE = {
  id: 'my-org-custom-rule',
  meta: { title: 'My custom rule', tags: ['custom'], defaultSeverity: 'serious' },
  runInPage(ctx) {
    const el = ctx.document.querySelector('.my-widget');
    return el ? { outcome: 'fail', occurrences: [{ __node: el }] } : { outcome: 'notApplicable', occurrences: [] };
  }
};

// A second, distinct rule ID -- used to prove withCustomRules() can register
// more than one rule at once (array form) and accumulates across calls.
const SECOND_CUSTOM_RULE = {
  id: 'my-org-second-custom-rule',
  meta: { title: 'My second custom rule', tags: ['custom'] },
  runInPage(ctx) {
    const el = ctx.document.querySelector('.my-other-widget');
    return el ? { outcome: 'fail', occurrences: [{ __node: el }] } : { outcome: 'notApplicable', occurrences: [] };
  }
};

// Exercises the optional `applicability` field -- also accepted as a live
// function and converted the same way as runInPage. When applicability
// returns false, surea11y reports 'notApplicable' WITHOUT ever invoking
// runInPage; runInPage here always reports 'pass' so the two outcomes are
// unambiguous proof of which path ran.
const CUSTOM_RULE_WITH_APPLICABILITY = {
  id: 'my-org-conditional-custom-rule',
  meta: { title: 'Conditional custom rule', tags: ['custom'] },
  applicability(ctx) {
    return !!ctx.document.querySelector('.applicability-gate');
  },
  runInPage() {
    return { outcome: 'pass', occurrences: [] };
  }
};

test('A11yCoreBuilder.analyze() scans a real page and returns surea11y\'s native result shape', async () => {
  await browser.url('data:text/html,<html><body><img src="x.png"><button></button></body></html>');

  const results = await new A11yCoreBuilder({ browser }).analyze();

  assert.ok(Array.isArray(results.checksResults));
  const fails = results.checksResults.filter((r) => r.outcome === 'fail');
  assert.ok(fails.some((r) => r.ruleId === 'button-name-present'));
  assert.ok(fails.some((r) => r.ruleId === 'img-alt-present'));
});

test('A11yCoreBuilder: include() scopes the scan to one region', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<section id="a"><img src="x.png"></section>' +
    '<section id="b"><img src="y.png" alt=""></section>' +
    '</body></html>'
  );

  const results = await new A11yCoreBuilder({ browser }).include('#b').analyze();
  const rule = results.checksResults.find((r) => r.ruleId === 'img-alt-present');
  assert.strictEqual(rule.outcome, 'pass');
});

test('A11yCoreBuilder: include() called twice scans the union of both regions', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<section id="a"><img src="x.png"></section>' +
    '<section id="b"><img src="y.png"></section>' +
    '<section id="c"><img src="z.png" alt="decorative"></section>' +
    '</body></html>'
  );

  const results = await new A11yCoreBuilder({ browser }).include('#a').include('#b').analyze();
  const rule = results.checksResults.find((r) => r.ruleId === 'img-alt-present');
  assert.strictEqual(rule.outcome, 'fail');
  assert.strictEqual(rule.occurrences.length, 2); // #a and #b's images, not #c's
});

test('A11yCoreBuilder: scoping methods (include/exclude/withRules/etc.) accumulate across analyze() calls on the same instance -- create one builder per scan', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<section id="a"><img src="x.png"></section>' +
    '<section id="b"><img src="y.png"></section>' +
    '</body></html>'
  );

  // The builder is a mutable object with no reset between analyze() calls
  // -- include()/exclude()/withRules()/disableRules()/withTags()/
  // disableTags()/options() all push onto or merge into internal arrays/
  // objects that persist for the instance's lifetime. This is intentional
  // for "call include() multiple times within ONE scan" (see the test
  // above), but the same accumulation applies across separate analyze()
  // calls if you reuse an instance -- documented here so it's a known,
  // tested behavior rather than a silent surprise for anyone holding a
  // builder across multiple assertions. See README.md's own note.
  const builder = new A11yCoreBuilder({ browser });
  const first = await builder.include('#a').analyze();
  const second = await builder.include('#b').analyze(); // scope is now #a AND #b, not just #b

  const firstRule = first.checksResults.find((r) => r.ruleId === 'img-alt-present');
  const secondRule = second.checksResults.find((r) => r.ruleId === 'img-alt-present');
  assert.deepStrictEqual(firstRule.occurrences.map((o) => o.selector), ['#a > img']);
  assert.deepStrictEqual(secondRule.occurrences.map((o) => o.selector), ['#a > img', '#b > img']);
});

test('A11yCoreBuilder: reportOnly()/frames()/elementRef() overwrite on repeated calls, unlike the accumulating scoping methods above', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  const builder = new A11yCoreBuilder({ browser }).reportOnly(['fail']);
  await builder.analyze();
  // Calling reportOnly() again REPLACES the previous outcomes list rather
  // than merging with it -- unlike include()/withRules()/etc. above.
  const results = await builder.reportOnly(['pass']).analyze();

  assert.ok(results.checksResults.length > 0);
  assert.ok(results.checksResults.every((r) => r.outcome === 'pass'));
});

test('A11yCoreBuilder: exclude() skips elements inside the excluded subtree', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<div id="excluded"><img src="x.png"></div>' +
    '<div id="included"><img src="y.png" alt=""></div>' +
    '</body></html>'
  );

  const results = await new A11yCoreBuilder({ browser }).exclude('#excluded').analyze();
  const rule = results.checksResults.find((r) => r.ruleId === 'img-alt-present');
  assert.strictEqual(rule.outcome, 'pass');
});

test('A11yCoreBuilder: include() and exclude() combined -- scoped to a region, minus a sub-part of it', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<section id="scope"><div id="excluded"><img src="x.png"></div><img src="y.png"></section>' +
    '<img src="z.png">' + // outside #scope entirely -- must not count either
    '</body></html>'
  );

  const results = await new A11yCoreBuilder({ browser }).include('#scope').exclude('#excluded').analyze();
  const rule = results.checksResults.find((r) => r.ruleId === 'img-alt-present');
  assert.strictEqual(rule.outcome, 'fail');
  assert.deepStrictEqual(rule.occurrences.map((o) => o.selector), ['#scope > img']);
});

test('A11yCoreBuilder: disableRules() removes a rule from the result entirely', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  const results = await new A11yCoreBuilder({ browser })
    .disableRules(['button-name-present'])
    .analyze();

  const rule = results.checksResults.find((r) => r.ruleId === 'button-name-present');
  assert.strictEqual(rule, undefined);
});

test('A11yCoreBuilder: withRules() only runs the given rule IDs', async () => {
  await browser.url('data:text/html,<html><body><img src=x.png><button></button></body></html>');

  const results = await new A11yCoreBuilder({ browser })
    .withRules(['img-alt-present'])
    .analyze();

  assert.deepStrictEqual(results.checksResults.map((r) => r.ruleId), ['img-alt-present']);
});

test('A11yCoreBuilder: withRules() and disableRules() combined on the same rule ID -- disableRules wins', async () => {
  await browser.url('data:text/html,<html><body><img src=x.png><button></button></body></html>');

  // surea11y applies excludeRuleIds *after* includeRuleIds (see
  // ../surea11y/docs/ENGINE_OPTIONS.md) -- disableRules() should win over
  // withRules() when the same ID appears in both.
  const results = await new A11yCoreBuilder({ browser })
    .withRules(['img-alt-present', 'button-name-present'])
    .disableRules(['img-alt-present'])
    .analyze();

  assert.deepStrictEqual(results.checksResults.map((r) => r.ruleId), ['button-name-present']);
});

test('A11yCoreBuilder: disableTags() never runs rules carrying any of the given tags', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  // button-name-present carries wcag412 -- disabling that tag should remove it.
  const results = await new A11yCoreBuilder({ browser }).disableTags(['wcag412']).analyze();
  assert.ok(!results.checksResults.some((r) => r.ruleId === 'button-name-present'));
});

test('A11yCoreBuilder: withTags() only runs rules carrying at least one of the given tags', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  const results = await new A11yCoreBuilder({ browser }).withTags(['wcag412']).analyze();
  assert.ok(results.checksResults.length > 0);
  // button-name-present carries wcag412 -- should still be present.
  assert.ok(results.checksResults.some((r) => r.ruleId === 'button-name-present'));
});

test('A11yCoreBuilder: withTags() and disableTags() combined on the same tag -- disableTags wins, leaving nothing', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  const results = await new A11yCoreBuilder({ browser }).withTags(['wcag412']).disableTags(['wcag412']).analyze();
  assert.deepStrictEqual(results.checksResults, []);
});

test('A11yCoreBuilder: withRules() and withTags() combined require BOTH to match (surea11y\'s default "and" includeMode)', async () => {
  await browser.url('data:text/html,<html><body><img src=x.png><button></button></body></html>');

  // surea11y's default includeMode is 'and' when both an ID include and a
  // tag include are given (see ../surea11y/docs/ENGINE_OPTIONS.md) -- this
  // binding doesn't expose includeMode, so combining withRules() and
  // withTags() is stricter than either alone, not an OR of the two. Worth
  // locking down since it's non-obvious: img-alt-present doesn't carry
  // wcag412, so this combination yields nothing even though img-alt-present
  // alone matches withRules() and button-name-present alone matches wcag412.
  const results = await new A11yCoreBuilder({ browser })
    .withRules(['img-alt-present'])
    .withTags(['wcag412'])
    .analyze();

  assert.deepStrictEqual(results.checksResults, []);
});

test('A11yCoreBuilder: options() merges into engineOptions and is actually applied', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  const results = await new A11yCoreBuilder({ browser }).options({ locale: 'fr' }).analyze();
  const rule = results.checksResults.find((r) => r.ruleId === 'button-name-present');
  assert.ok(rule, 'button-name-present should be present in the result');
  // Each result echoes back the *resolved* engineOptions it actually ran
  // under (see surea11y's docs/OUTPUT_SCHEMA.md), rather than just
  // presence, confirms .options() really reached the engine instead of
  // being silently dropped.
  assert.strictEqual(rule.engineOptions.locale, 'fr');
});

test('A11yCoreBuilder: options({ customRules }) registers a runtime custom rule via surea11y\'s engineOptions passthrough', async () => {
  await browser.url('data:text/html,<html><body><div class="my-widget"></div></body></html>');

  // No dedicated builder method for this yet -- .options() already
  // forwards arbitrary engineOptions, including surea11y's customRules
  // runtime-registration escape hatch (see ../surea11y/docs/ENGINE_OPTIONS.md).
  const results = await new A11yCoreBuilder({ browser })
    .options({ customRules: [MY_ORG_CUSTOM_RULE] })
    .analyze();

  const custom = results.checksResults.find((r) => r.ruleId === 'my-org-custom-rule');
  assert.ok(custom, 'custom rule should appear in checksResults like a built-in rule');
  assert.strictEqual(custom.outcome, 'fail');
  // Confirms the custom rule's occurrence gets the same automatic
  // selector/structuralPath fill-in a built-in rule's does, not a raw
  // pass-through of whatever the custom runInPage returned.
  assert.strictEqual(custom.occurrences[0].selector, 'html > body > div');
  assert.deepStrictEqual(custom.occurrences[0].structuralPath, [1, 0]);
});

test('A11yCoreBuilder: options({ customRules }) combined with frames(true) -- the custom rule runs in every frame, not just the top one', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<div class="my-widget"></div>' +
    '<iframe srcdoc="%3Chtml%3E%3Cbody%3E%3Cdiv class=my-widget%3E%3C/div%3E%3C/body%3E%3C/html%3E"></iframe>' +
    '</body></html>'
  );
  await waitForFrames(1);

  const results = await new A11yCoreBuilder({ browser })
    .frames(true)
    .options({ customRules: [MY_ORG_CUSTOM_RULE] })
    .analyze();

  assert.strictEqual(results.topFrame.checksResults.find((r) => r.ruleId === 'my-org-custom-rule').outcome, 'fail');
  assert.strictEqual(results.frames[0].checksResults.find((r) => r.ruleId === 'my-org-custom-rule').outcome, 'fail');
});

test('A11yCoreBuilder: options({ customRules }) combined with reportOnly() -- the custom rule is filtered the same as a built-in one', async () => {
  await browser.url('data:text/html,<html><body><div class="my-widget"></div></body></html>');

  const results = await new A11yCoreBuilder({ browser })
    .options({ customRules: [MY_ORG_CUSTOM_RULE] })
    .reportOnly(['fail'])
    .analyze();

  assert.ok(results.checksResults.some((r) => r.ruleId === 'my-org-custom-rule'));
  assert.ok(results.checksResults.every((r) => r.outcome === 'fail'));
});

test('A11yCoreBuilder: withCustomRules() registers a runtime custom rule, converting a live runInPage function to a source string automatically', async () => {
  await browser.url('data:text/html,<html><body><div class="my-widget"></div></body></html>');

  // MY_ORG_CUSTOM_RULE_LIVE's runInPage is a real, live function -- unlike
  // the raw .options({ customRules }) passthrough above, which requires a
  // pre-stringified function, withCustomRules() must convert it itself.
  const results = await new A11yCoreBuilder({ browser })
    .withCustomRules(MY_ORG_CUSTOM_RULE_LIVE)
    .analyze();

  const custom = results.checksResults.find((r) => r.ruleId === 'my-org-custom-rule');
  assert.ok(custom, 'custom rule should appear in checksResults like a built-in rule');
  assert.strictEqual(custom.outcome, 'fail');
  assert.strictEqual(custom.occurrences[0].selector, 'html > body > div');
});

test('A11yCoreBuilder: withCustomRules() accepts an array to register multiple rules in one call', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<div class="my-widget"></div>' +
    '<div class="my-other-widget"></div>' +
    '</body></html>'
  );

  const results = await new A11yCoreBuilder({ browser })
    .withCustomRules([MY_ORG_CUSTOM_RULE_LIVE, SECOND_CUSTOM_RULE])
    .analyze();

  assert.strictEqual(results.checksResults.find((r) => r.ruleId === 'my-org-custom-rule').outcome, 'fail');
  assert.strictEqual(results.checksResults.find((r) => r.ruleId === 'my-org-second-custom-rule').outcome, 'fail');
});

test('A11yCoreBuilder: withCustomRules() accumulates across repeated calls, like withRules()/withTags()', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<div class="my-widget"></div>' +
    '<div class="my-other-widget"></div>' +
    '</body></html>'
  );

  const results = await new A11yCoreBuilder({ browser })
    .withCustomRules(MY_ORG_CUSTOM_RULE_LIVE)
    .withCustomRules(SECOND_CUSTOM_RULE) // adds a second rule, doesn't replace the first
    .analyze();

  assert.strictEqual(results.checksResults.find((r) => r.ruleId === 'my-org-custom-rule').outcome, 'fail');
  assert.strictEqual(results.checksResults.find((r) => r.ruleId === 'my-org-second-custom-rule').outcome, 'fail');
});

test('A11yCoreBuilder: withCustomRules() composes with a raw options({ customRules }) call rather than clobbering it', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<div class="my-widget"></div>' +
    '<div class="my-other-widget"></div>' +
    '</body></html>'
  );

  const results = await new A11yCoreBuilder({ browser })
    .options({ customRules: [MY_ORG_CUSTOM_RULE] })
    .withCustomRules(SECOND_CUSTOM_RULE)
    .analyze();

  assert.strictEqual(results.checksResults.find((r) => r.ruleId === 'my-org-custom-rule').outcome, 'fail');
  assert.strictEqual(results.checksResults.find((r) => r.ruleId === 'my-org-second-custom-rule').outcome, 'fail');
});

test('A11yCoreBuilder: withCustomRules() runs the rule in every frame when combined with frames(true)', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<div class="my-widget"></div>' +
    '<iframe srcdoc="%3Chtml%3E%3Cbody%3E%3Cdiv class=my-widget%3E%3C/div%3E%3C/body%3E%3C/html%3E"></iframe>' +
    '</body></html>'
  );
  await waitForFrames(1);

  const results = await new A11yCoreBuilder({ browser })
    .frames(true)
    .withCustomRules(MY_ORG_CUSTOM_RULE_LIVE)
    .analyze();

  assert.strictEqual(results.topFrame.checksResults.find((r) => r.ruleId === 'my-org-custom-rule').outcome, 'fail');
  assert.strictEqual(results.frames[0].checksResults.find((r) => r.ruleId === 'my-org-custom-rule').outcome, 'fail');
});

test('A11yCoreBuilder: withCustomRules() is filtered the same as a built-in rule when combined with reportOnly()', async () => {
  await browser.url('data:text/html,<html><body><div class="my-widget"></div></body></html>');

  const results = await new A11yCoreBuilder({ browser })
    .withCustomRules(MY_ORG_CUSTOM_RULE_LIVE)
    .reportOnly(['fail'])
    .analyze();

  assert.ok(results.checksResults.some((r) => r.ruleId === 'my-org-custom-rule'));
  assert.ok(results.checksResults.every((r) => r.outcome === 'fail'));
});

test('A11yCoreBuilder: withCustomRules() converts a live applicability function too, and respects its true/false result', async () => {
  await browser.url('data:text/html,<html><body><div class="applicability-gate"></div></body></html>');
  const applicableResults = await new A11yCoreBuilder({ browser })
    .withCustomRules(CUSTOM_RULE_WITH_APPLICABILITY)
    .analyze();
  assert.strictEqual(
    applicableResults.checksResults.find((r) => r.ruleId === 'my-org-conditional-custom-rule').outcome,
    'pass'
  );

  await browser.url('data:text/html,<html><body></body></html>');
  const notApplicableResults = await new A11yCoreBuilder({ browser })
    .withCustomRules(CUSTOM_RULE_WITH_APPLICABILITY)
    .analyze();
  assert.strictEqual(
    notApplicableResults.checksResults.find((r) => r.ruleId === 'my-org-conditional-custom-rule').outcome,
    'notApplicable'
  );
});

test('A11yCoreBuilder: withCustomRules() still accepts an already-stringified runInPage, same as the raw options() passthrough', async () => {
  await browser.url('data:text/html,<html><body><div class="my-widget"></div></body></html>');

  const results = await new A11yCoreBuilder({ browser })
    .withCustomRules(MY_ORG_CUSTOM_RULE) // runInPage is already a string here
    .analyze();

  assert.strictEqual(results.checksResults.find((r) => r.ruleId === 'my-org-custom-rule').outcome, 'fail');
});

test('A11yCoreBuilder: withCustomRules() throws synchronously on a missing/empty id, instead of failing silently deep in the page', () => {
  assert.throws(
    () => new A11yCoreBuilder({ browser: { execute: () => {} } }).withCustomRules({ runInPage: () => ({}) }),
    /requires a non-empty string `id`/
  );
  assert.throws(
    () => new A11yCoreBuilder({ browser: { execute: () => {} } }).withCustomRules({ id: '', runInPage: () => ({}) }),
    /requires a non-empty string `id`/
  );
});

test('A11yCoreBuilder: withCustomRules() throws synchronously when runInPage is missing or not a function/string', () => {
  assert.throws(
    () => new A11yCoreBuilder({ browser: { execute: () => {} } }).withCustomRules({ id: 'no-run-fn' }),
    /requires a `runInPage` function or function-source string/
  );
  assert.throws(
    () => new A11yCoreBuilder({ browser: { execute: () => {} } }).withCustomRules({ id: 'bad-run-fn', runInPage: 123 }),
    /requires a `runInPage` function or function-source string/
  );
  assert.throws(
    () => new A11yCoreBuilder({ browser: { execute: () => {} } }).withCustomRules({ id: 'empty-run-fn', runInPage: '' }),
    /requires a `runInPage` function or function-source string/
  );
});

test('A11yCoreBuilder: withCustomRules() throws synchronously when applicability is provided but not a function/string', () => {
  assert.throws(
    () => new A11yCoreBuilder({ browser: { execute: () => {} } }).withCustomRules({
      id: 'bad-applicability',
      runInPage: () => ({}),
      applicability: 123
    }),
    /`applicability` must be a function or function-source string/
  );
});

test('A11yCoreBuilder: withCustomRules() rejects the whole call (no partial registration) when one descriptor in an array is invalid', () => {
  const builder = new A11yCoreBuilder({ browser: { execute: () => {} } });
  assert.throws(
    () => builder.withCustomRules([MY_ORG_CUSTOM_RULE_LIVE, { id: '', runInPage: () => ({}) }]),
    /requires a non-empty string `id`/
  );
  // Confirms the valid entry earlier in the array wasn't partially pushed
  // onto internal state before the invalid one threw.
  assert.strictEqual(builder._customRules.length, 0);
});

test('A11yCoreBuilder: frames(true) with no sub-frames returns { topFrame, frames: [] }', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  const results = await new A11yCoreBuilder({ browser }).frames(true).analyze();

  assert.ok(Array.isArray(results.topFrame.checksResults));
  assert.ok(results.topFrame.checksResults.some((r) => r.ruleId === 'button-name-present' && r.outcome === 'fail'));
  assert.deepStrictEqual(results.frames, []);
});

test('A11yCoreBuilder: frames(true) scans a sub-frame and keeps its findings separate from the top frame', async () => {
  // <iframe srcdoc> creates a real, distinct sub-frame with zero network
  // dependency and fully deterministic content -- good for verifying the
  // orchestration logic itself (topFrame vs. frames[], not double-counting).
  await browser.url(
    'data:text/html,<html><body>' +
    '<button>Top button, has a name</button>' +
    '<iframe srcdoc="%3Chtml%3E%3Cbody%3E%3Cimg src=x.png%3E%3C/body%3E%3C/html%3E"></iframe>' +
    '</body></html>'
  );
  await waitForFrames(1);

  const results = await new A11yCoreBuilder({ browser }).frames(true).analyze();

  // Top frame has no img-alt-present issue (no <img> there at all) and no
  // button-name-present failure (the button has real text).
  const topButtonRule = results.topFrame.checksResults.find((r) => r.ruleId === 'button-name-present');
  assert.strictEqual(topButtonRule.outcome, 'pass');

  assert.strictEqual(results.frames.length, 1);
  const frameImgRule = results.frames[0].checksResults.find((r) => r.ruleId === 'img-alt-present');
  assert.strictEqual(frameImgRule.outcome, 'fail');
});

test('A11yCoreBuilder: frames(true) reads frames as core does -- hidden, excluded, out-of-scope and empty ones left out, an aria-hidden one scanned as aria-hidden, one in a shadow root found, each under its own url', { skip: FRAME_POLICY }, async () => {
  const inner = (body) => encodeURIComponent(`<html><body>${body}</body></html>`).replace(/'/g, '%27');
  await browser.url(
    'data:text/html,<html><body><main id="main">' +
    `<iframe id="hid" style="display:none" srcdoc="${inner('<img src=a.png>')}"></iframe>` +
    `<div class="ad"><iframe id="exc" srcdoc="${inner('<img src=a.png>')}"></iframe></div>` +
    `<div aria-hidden="true"><iframe id="ah" srcdoc="${inner('<img src=a.png>')}"></iframe></div>` +
    '<iframe id="empty"></iframe>' +
    '<x-host></x-host>' +
    '</main>' +
    `<iframe id="out" srcdoc="${inner('<img src=a.png>')}"></iframe>` +
    '<script>document.querySelector("x-host").attachShadow({mode:"open"}).innerHTML=' +
    `'<iframe srcdoc="${inner('<img src=s.png>')}"></iframe>'` +
    '</script></body></html>'
  );
  await waitForFrames(5, 300);

  const results = await new A11yCoreBuilder({ browser, url: 'https://example.test/top' })
    .include('#main')
    .exclude('.ad')
    .frames(true)
    .analyze();
  assert.strictEqual(results.topFrame.url, 'https://example.test/top');
  assert.strictEqual(results.frames.length, 2, JSON.stringify(results.frames.map((f) => f.url || f.error)));
  const fails = (f) => f.checksResults.filter((r) => r.outcome === 'fail').map((r) => r.ruleId);
  const [ah, shadowed] = results.frames;
  assert.ok(!fails(ah).includes('img-alt-present'), 'out of the accessibility tree, a name is no rule');
  assert.ok(fails(shadowed).includes('img-alt-present'), 'a frame in a shadow root is scanned');
  assert.ok(results.frames.every((f) => f.url !== 'https://example.test/top'), 'a frame keeps its own url');
});

test('A11yCoreBuilder: frames(true) recurses into nested iframes-within-iframes, flattening every depth into frames[]', async () => {
  // WebdriverIO's $$("iframe") only sees a context's DIRECT children, so
  // reaching a grandchild frame needs real recursion through switchFrame()
  // (see A11yCoreBuilder._scanChildFrames). This is the
  // WebdriverIO-specific piece with no direct analogue in the sibling
  // bindings' page.frames() (which already returns every frame flat), so it
  // gets its own test. Top -> child (has an <img>) -> grandchild (has an
  // unlabeled <button>); frames[] should carry both, flattened.
  const grandchild = 'data:text/html,<html><body><button></button></body></html>';
  const child = 'data:text/html,' + encodeURIComponent(
    '<html><body><img src="x.png"><iframe src="' + grandchild + '"></iframe></body></html>'
  );
  await browser.url('data:text/html,' + encodeURIComponent(
    '<html><body><h1>top</h1><iframe src="' + child + '"></iframe></body></html>'
  ));
  await waitForFrames(1, 300);

  const results = await new A11yCoreBuilder({ browser }).frames(true).reportOnly(['fail']).analyze();

  assert.strictEqual(results.frames.length, 2, 'both the child and the nested grandchild frame should be scanned');
  const anyImgFail = results.frames.some((f) => f.checksResults && f.checksResults.some((r) => r.ruleId === 'img-alt-present'));
  const anyButtonFail = results.frames.some((f) => f.checksResults && f.checksResults.some((r) => r.ruleId === 'button-name-present'));
  assert.ok(anyImgFail, 'the child frame\'s missing-alt image should be found');
  assert.ok(anyButtonFail, 'the nested grandchild frame\'s unlabeled button should be found');
});

test('A11yCoreBuilder: reportOnly() filters checksResults down to the given outcomes', async () => {
  await browser.url('data:text/html,<html><body><img src="x.png"><button></button></body></html>');

  const results = await new A11yCoreBuilder({ browser }).reportOnly(['fail']).analyze();

  assert.ok(results.checksResults.length > 0);
  assert.ok(results.checksResults.every((r) => r.outcome === 'fail'));
  assert.ok(results.checksResults.some((r) => r.ruleId === 'button-name-present'));
});

test('A11yCoreBuilder: reportOnly() rejects an invalid outcome value', () => {
  assert.throws(
    () => new A11yCoreBuilder({ browser: { execute: () => {} } }).reportOnly(['nope']),
    /invalid outcome "nope"/
  );
});

test('A11yCoreBuilder: reportOnly() applies per-frame when combined with frames(true)', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<button>Top button, has a name</button>' +
    '<iframe srcdoc="%3Chtml%3E%3Cbody%3E%3Cimg src=x.png%3E%3C/body%3E%3C/html%3E"></iframe>' +
    '</body></html>'
  );
  await waitForFrames(1);

  const results = await new A11yCoreBuilder({ browser }).frames(true).reportOnly(['fail']).analyze();

  assert.ok(results.topFrame.checksResults.every((r) => r.outcome === 'fail'));
  assert.ok(results.frames[0].checksResults.every((r) => r.outcome === 'fail'));
  assert.ok(results.frames[0].checksResults.some((r) => r.ruleId === 'img-alt-present'));
});

test('A11yCoreBuilder: elementRef(true) attaches a live, usable WebdriverIO.Element to each fail/cantTell occurrence', async () => {
  await browser.url('data:text/html,<html><body><img id="pic" src="x.png"></body></html>');

  const results = await new A11yCoreBuilder({ browser }).elementRef(true).analyze();

  const rule = results.checksResults.find((r) => r.ruleId === 'img-alt-present');
  assert.strictEqual(rule.outcome, 'fail');
  const [occurrence] = rule.occurrences;
  assert.ok(occurrence.element, 'occurrence should carry a live WebdriverIO.Element');
  // Prove it's a real, usable element into the page -- not just a truthy
  // placeholder -- by reading a live DOM property through it. WebdriverIO's
  // element API is .getProperty('id'), not Puppeteer's .evaluate(el => el.id).
  const id = await occurrence.element.getProperty('id');
  assert.strictEqual(id, 'pic');
});

test('A11yCoreBuilder: reportOnly() and elementRef(true) combined -- surviving occurrences still carry a usable element', async () => {
  await browser.url('data:text/html,<html><body><img id="pic" src="x.png"><button></button></body></html>');

  const results = await new A11yCoreBuilder({ browser }).reportOnly(['fail']).elementRef(true).analyze();

  assert.ok(results.checksResults.every((r) => r.outcome === 'fail'));
  const rule = results.checksResults.find((r) => r.ruleId === 'img-alt-present');
  const id = await rule.occurrences[0].element.getProperty('id');
  assert.strictEqual(id, 'pic');
});

test('A11yCoreBuilder: elementRef(true) leaves element null for an occurrence with no resolvable selector, instead of throwing', async () => {
  await browser.url('data:text/html,<html><body><button>x</button></body></html>');

  // contrast-enhanced can report a page-wide occurrence with
  // selector: "" (no single target element) -- confirms .elementRef(true)
  // doesn't crash calling browser.$("") on it. Unlike Puppeteer/Playwright's
  // .$("") (which resolves to null), WebdriverIO's browser.$("") THROWS
  // ("invalid selector: No selector specified") -- verified with a real run
  // -- so the empty-selector guard matters even more here; the occurrence's
  // `element` is left null rather than either throwing or holding a bogus ref.
  const results = await new A11yCoreBuilder({ browser }).elementRef(true).analyze();
  const rule = results.checksResults.find((r) => r.ruleId === 'contrast-enhanced');
  const occurrence = rule.occurrences.find((o) => o.selector === '');
  assert.ok(occurrence, 'expected an occurrence with an empty selector on this page');
  assert.strictEqual(occurrence.element, null);
});

test('A11yCoreBuilder: elementRef(true) resolves against each frame\'s own document when combined with frames(true)', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<button>Top button, has a name</button>' +
    '<iframe srcdoc="%3Chtml%3E%3Cbody%3E%3Cimg id=inner src=x.png%3E%3C/body%3E%3C/html%3E"></iframe>' +
    '</body></html>'
  );
  await waitForFrames(1);

  const results = await new A11yCoreBuilder({ browser }).frames(true).elementRef(true).analyze();

  const rule = results.frames[0].checksResults.find((r) => r.ruleId === 'img-alt-present');
  assert.strictEqual(rule.outcome, 'fail');
  // The sub-frame element was resolved against that frame's own document.
  // WebdriverIO caveat (see A11yCoreBuilder#elementRef): a sub-frame element
  // is only usable while switched into its frame, so re-enter it before
  // reading a live property back through the element.
  await browser.switchFrame((await browser.$$('iframe'))[0]);
  try {
    const id = await rule.occurrences[0].element.getProperty('id');
    assert.strictEqual(id, 'inner');
  } finally {
    await browser.switchFrame(null);
  }
});

test('A11yCoreBuilder: frames(true) scans a genuinely cross-origin iframe (no surea11y engine support needed for this)', async () => {
  // example.org is IANA-reserved specifically for use in documentation/
  // testing and is about as stable a real external dependency as exists --
  // this is the exact page used to empirically verify that cross-origin
  // frame scanning needs no engine work, the same claim the sibling bindings
  // already verified for themselves. WebdriverIO's automation layer
  // (WebDriver/BiDi) switches into a cross-origin frame the same as CDP does
  // for Puppeteer/Playwright -- confirmed here with a real run, not assumed.
  await browser.url('data:text/html,<html><body><iframe src="https://example.org/"></iframe></body></html>');
  await waitForFrames(1, 800);

  const results = await new A11yCoreBuilder({ browser }).frames(true).analyze();

  assert.strictEqual(results.frames.length, 1);
  assert.ok(!results.frames[0].error, `Cross-origin frame scan should not error: ${results.frames[0].error}`);
  assert.ok(Array.isArray(results.frames[0].checksResults));
  assert.ok(results.frames[0].checksResults.length > 0);
});

// ---- @surea11y/core 1.10.0: engine errors, scan gaps, shadow DOM, version ----

const CORE_VERSION = require('@surea11y/core/package.json').version;

function dataUrl(html) {
  return 'data:text/html,' + encodeURIComponent(html);
}

// Runs fn with console.warn captured, returning what it printed.
async function captureWarnings(fn) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return warnings;
}

test('A11yCoreBuilder: the result names the @surea11y/core release that produced it (engine.version)', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  const results = await new A11yCoreBuilder({ browser }).analyze();

  assert.strictEqual(results.engine.version, CORE_VERSION);
});

test('A11yCoreBuilder: a rule list that names no known rule rejects with an EngineError whose code is INVALID_RUN_ONLY', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  await assert.rejects(
    new A11yCoreBuilder({ browser }).withRules(['no-such-rule']).analyze(),
    (e) => {
      assert.ok(e instanceof EngineError);
      assert.strictEqual(e.name, 'EngineError');
      assert.strictEqual(e.code, 'INVALID_RUN_ONLY');
      assert.strictEqual(e.selector, null);
      return true;
    }
  );
});

test('A11yCoreBuilder: a tag list that names no known tag rejects with INVALID_RUN_ONLY, also under frames(true)', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  await assert.rejects(
    new A11yCoreBuilder({ browser }).withTags(['wcag2.2aa']).frames(true).analyze(),
    (e) => e instanceof EngineError && e.code === 'INVALID_RUN_ONLY'
  );
});

test('A11yCoreBuilder: withTags()/withRules() throw at the call for a missing value, with code INVALID_RUN_ONLY', () => {
  const builder = new A11yCoreBuilder({ browser: { execute() {} } });
  for (const call of [() => builder.withTags(undefined), () => builder.withRules(''), () => builder.disableTags(null)]) {
    assert.throws(call, (e) => e instanceof TypeError && e.code === 'INVALID_RUN_ONLY');
  }
});

test('A11yCoreBuilder: an include() selector the browser cannot parse rejects with INVALID_CONTEXT_SELECTOR and names it', async () => {
  await browser.url('data:text/html,<html><body><button></button></body></html>');

  await assert.rejects(
    new A11yCoreBuilder({ browser }).include('main[[').analyze(),
    (e) => e instanceof EngineError && e.code === 'INVALID_CONTEXT_SELECTOR' && e.selector === 'main[['
  );
});

test('A11yCoreBuilder: an include() scope that matches nothing scans nothing, says so in contextMatch, and warns', async () => {
  await browser.url('data:text/html,<html><body><img src="x.png"></body></html>');

  let results;
  const warnings = await captureWarnings(async () => {
    results = await new A11yCoreBuilder({ browser }).include('.no-such-region').analyze();
  });

  assert.deepStrictEqual(results.contextMatch, { elementCount: 0, unmatchedSelectors: ['.no-such-region'] });
  assert.ok(results.checksResults.every((r) => r.outcome === 'notApplicable'));
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /^@surea11y\/webdriverio .*Nothing was scanned: the scan scope matched no element \("\.no-such-region"\)\./);
});

test('A11yCoreBuilder: a custom rule that did not run is reported in skippedCustomRules and warned about', async () => {
  await browser.url('data:text/html,<html><body><button>Ok</button></body></html>');

  let results;
  const warnings = await captureWarnings(async () => {
    results = await new A11yCoreBuilder({ browser })
      .options({ customRules: [{ id: 'broken-custom-rule', meta: { title: 'Broken' }, runInPage: 'not a function' }] })
      .analyze();
  });

  assert.strictEqual(results.skippedCustomRules.length, 1);
  assert.strictEqual(results.skippedCustomRules[0].id, 'broken-custom-rule');
  assert.ok(!results.checksResults.some((r) => r.ruleId === 'broken-custom-rule'));
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /Custom rule "broken-custom-rule" did not run: /);
});

test('A11yCoreBuilder: a clean scan prints no warning', async () => {
  await browser.url('data:text/html,<html><body><main><button>Ok</button></main></body></html>');

  const warnings = await captureWarnings(async () => {
    await new A11yCoreBuilder({ browser }).include('main').analyze();
  });

  assert.deepStrictEqual(warnings, []);
});

test('A11yCoreBuilder: logger() receives each scan gap with the result, instead of console.warn', async () => {
  await browser.url('data:text/html,<html><body><button>Ok</button></body></html>');

  const seen = [];
  let results;
  const warnings = await captureWarnings(async () => {
    results = await new A11yCoreBuilder({ browser })
      .include('.no-such-region')
      .options({ customRules: [{ id: 'broken-custom-rule', meta: { title: 'Broken' }, runInPage: 'not a function' }] })
      .logger((gap, frame) => seen.push([gap.kind, frame]))
      .analyze();
  });

  assert.deepStrictEqual(warnings, []);
  assert.deepStrictEqual(seen.map(([kind]) => kind), ['context-not-found', 'custom-rule-skipped']);
  assert.ok(seen.every(([, frame]) => frame.url === results.url && Array.isArray(frame.checksResults)));
});

test('A11yCoreBuilder: logger(() => {}) silences the scan-gap warnings, and logger(null) brings them back', async () => {
  await browser.url('data:text/html,<html><body><img src="x.png"></body></html>');

  const builder = new A11yCoreBuilder({ browser }).include('.no-such-region').logger(() => {});
  assert.deepStrictEqual(await captureWarnings(() => builder.analyze()), []);
  const warnings = await captureWarnings(() => builder.logger(null).analyze());
  assert.strictEqual(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0], /^@surea11y\/webdriverio .*Nothing was scanned/);
});

test('A11yCoreBuilder: frames(true) with include() scopes the top frame and which of its frames are scanned; each scanned whole', { skip: FRAME_POLICY }, async () => {
  // The scope exists only in the top document. Passing it down would leave
  // the frame unscanned since core 1.10.0 (a selector that matches nothing
  // scans nothing), so sub-frames get no contextSelector, as
  // runa11yCoreAcrossFrames does.
  await browser.url(
    'data:text/html,<html><body>' +
    '<main><img src="top.png">' +
    '<iframe srcdoc="%3Chtml%3E%3Cbody%3E%3Cimg src=x.png%3E%3C/body%3E%3C/html%3E"></iframe></main>' +
    '<img src="outside.png" alt="">' +
    // Outside include()'s roots: left out, as core's own scan across frames leaves it.
    '<iframe srcdoc="%3Chtml%3E%3Cbody%3E%3Cimg src=y.png%3E%3C/body%3E%3C/html%3E"></iframe>' +
    '</body></html>'
  );
  await waitForFrames(2);

  const warnings = await captureWarnings(async () => {
    const results = await new A11yCoreBuilder({ browser }).include('main').frames(true).analyze();

    assert.deepStrictEqual(results.topFrame.contextMatch, { elementCount: 1, unmatchedSelectors: [] });
    const topImg = results.topFrame.checksResults.find((r) => r.ruleId === 'img-alt-present');
    assert.strictEqual(topImg.outcome, 'fail');
    assert.strictEqual(topImg.occurrences.length, 1);

    assert.strictEqual(results.frames.length, 1);
    assert.strictEqual(results.frames[0].contextSelector, null);
    assert.strictEqual(results.frames[0].contextMatch, null);
    const frameImg = results.frames[0].checksResults.find((r) => r.ruleId === 'img-alt-present');
    assert.strictEqual(frameImg.outcome, 'fail');
  });
  assert.deepStrictEqual(warnings, []);
});

test('A11yCoreBuilder: elementRef(true) resolves an occurrence inside a shadow tree through its shadow hosts', async () => {
  // Both images sit at "p > img" in their own tree. core gives the shadow
  // one that selector, which holds only inside the shadow root:
  // browser.$('p > img') finds the light-DOM image instead.
  await browser.url(dataUrl(
    '<html><body><p><img src="light.png" alt="Fine"></p>' +
    '<div id="host"></div>' +
    '<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = ' +
    '\'<p><img src="shadow.png"></p>\';</script>' +
    '</body></html>'
  ));

  const results = await new A11yCoreBuilder({ browser }).withRules(['img-alt-present']).elementRef(true).analyze();

  const rule = results.checksResults.find((r) => r.ruleId === 'img-alt-present');
  assert.strictEqual(rule.outcome, 'fail');
  assert.strictEqual(rule.occurrences.length, 1);
  const [occurrence] = rule.occurrences;
  assert.strictEqual(occurrence.selector, 'p:not(* > *) > img');
  assert.deepStrictEqual(occurrence.shadowHostSelectors, ['#host']);
  assert.strictEqual(occurrence.structuralPath, null);
  assert.ok(occurrence.element, 'occurrence should carry a live WebdriverIO.Element');
  assert.strictEqual(await occurrence.element.getAttribute('src'), 'shadow.png');
});

// A pack (@surea11y/core/pack, plain object form): a rule, a 7:1 variant of
// contrast-minimum, and a checklist profile with one item.
const ACME_PACK = {
  name: '@acme/a11y-rules',
  version: '1.0.0',
  namespace: 'acme',
  core: '*',
  title: 'Acme policy',
  rules: [
    {
      id: 'acme-no-widget',
      meta: { title: 'No widget', tags: ['house-rules'] },
      runInPage(ctx) {
        const el = ctx.document.querySelector('.my-widget');
        return el ? { outcome: 'fail', occurrences: [{ __node: el }] } : { outcome: 'pass' };
      }
    }
  ],
  variants: [
    {
      id: 'acme-contrast-enhanced',
      from: 'contrast-minimum',
      config: { normalTextRatio: 7, largeTextRatio: 4.5 },
      meta: {
        title: 'Text contrast is at least 7:1',
        tags: ['house-rules'],
        i18n: { titleKey: 'acmeContrastEnhanced_title', descriptionKey: 'acmeContrastEnhanced_description' }
      }
    }
  ],
  dictionaries: {
    en: {
      acmeContrastEnhanced_title: 'Text contrast is at least 7:1',
      acmeContrastEnhanced_description: 'Checks text contrast at 7:1.'
    }
  },
  profiles: { 'acme-1': { tags: ['wcag2a', 'wcag2aa', 'house-rules'] } },
  rollups: [{ id: 'acme-text', title: 'Text', checksIds: ['contrast-minimum', 'acme-contrast-enhanced'] }]
};

test('A11yCoreBuilder: withPacks() runs a pack in the page, its profile and variant included', async () => {
  await browser.url(
    'data:text/html,<html lang="en"><head><title>t</title></head><body><main>' +
    '<div class="my-widget">W</div><p style="color:%23767676;background:%23fff">Grey</p></main></body></html>'
  );
  const result = await new A11yCoreBuilder({ browser })
    .withPacks(ACME_PACK)
    .options({ profile: 'acme-1' })
    .analyze();
  assert.deepStrictEqual(result.engine.packs, ['@acme/a11y-rules@1.0.0']);
  assert.strictEqual(result.engine.profile, 'acme-1');
  const outcome = (id) => result.checksResults.find((r) => r.ruleId === id).outcome;
  assert.strictEqual(outcome('acme-no-widget'), 'fail');
  // #767676 on white is 4.54:1: core's rule passes, the 7:1 variant fails.
  assert.strictEqual(outcome('contrast-minimum'), 'pass');
  assert.strictEqual(outcome('acme-contrast-enhanced'), 'fail');
  assert.strictEqual(result.rulesResults.find((r) => r.ruleId === 'acme-text').outcome, 'fail');
});

test('A11yCoreBuilder: withPacks() runs the pack in every frame when combined with frames(true)', async () => {
  await browser.url(
    'data:text/html,<html><body>' +
    '<div class="my-widget"></div>' +
    '<iframe srcdoc="%3Chtml%3E%3Cbody%3E%3Cdiv class=my-widget%3E%3C/div%3E%3C/body%3E%3C/html%3E"></iframe>' +
    '</body></html>'
  );
  await waitForFrames(1);
  const results = await new A11yCoreBuilder({ browser }).frames(true).withPacks(ACME_PACK).analyze();
  for (const r of [results.topFrame, results.frames[0]]) {
    assert.deepStrictEqual(r.engine.packs, ['@acme/a11y-rules@1.0.0']);
    assert.strictEqual(r.checksResults.find((c) => c.ruleId === 'acme-no-widget').outcome, 'fail');
  }
});

test('A11yCoreBuilder: withPacks() can scan the same page twice', async () => {
  await browser.url(dataUrl('<html lang="en"><head><title>t</title></head><body><div class="my-widget">W</div></body></html>'));
  for (let i = 0; i < 2; i++) {
    const result = await new A11yCoreBuilder({ browser }).withPacks(ACME_PACK).withRules('acme-no-widget').analyze();
    assert.deepStrictEqual(result.checksResults.map((r) => [r.ruleId, r.outcome]), [['acme-no-widget', 'fail']]);
  }
});

test('A11yCoreBuilder: a pack the page does not run is a pack-skipped gap, and analyze() warns about it', async () => {
  await browser.url(dataUrl('<html lang="en"><head><title>t</title></head><body><img src="a.png"></body></html>'));
  let result;
  const warnings = await captureWarnings(async () => {
    result = await new A11yCoreBuilder({ browser }).options({ packs: ['@acme/not-registered@1.0.0'] }).withRules('img-alt-present').analyze();
  });
  const gaps = getScanGaps(result);
  assert.deepStrictEqual(gaps.map((g) => [g.kind, g.pack.name]), [['pack-skipped', '@acme/not-registered@1.0.0']]);
  assert.ok(warnings.some((w) => w.includes('Pack "@acme/not-registered@1.0.0" did not run')), warnings.join('\n'));
});

test('A11yCoreBuilder: withWcag() runs a WCAG target, and withBestPractices() adds the best practices', async () => {
  await browser.url(dataUrl('<html lang="en"><head><title>t</title></head><body><img src="a.png"></body></html>'));
  const target = await new A11yCoreBuilder({ browser }).withWcag('2.2', 'AA').analyze();
  const ids = target.checksResults.map((r) => r.ruleId);
  assert.strictEqual(target.engine.wcagVersion, '2.2');
  assert.ok(ids.includes('img-alt-present'));
  assert.ok(!ids.includes('duplicate-id'), '4.1.1 is no part of a WCAG 2.2 target');
  assert.ok(!ids.includes('region'));
  const withBest = await new A11yCoreBuilder({ browser }).withWcag('2.2', 'AA').withBestPractices().analyze();
  assert.ok(withBest.checksResults.some((r) => r.ruleId === 'region'));
});

test('A11yCoreBuilder: strictOptions rejects a misspelt option with an EngineError carrying INVALID_ENGINE_OPTIONS', async () => {
  await browser.url(dataUrl('<html lang="en"><head><title>t</title></head><body></body></html>'));
  await assert.rejects(
    () => new A11yCoreBuilder({ browser }).options({ strictOptions: true, lcoale: 'fr' }).analyze(),
    (err) => err instanceof EngineError && err.code === 'INVALID_ENGINE_OPTIONS' && /lcoale/.test(err.message)
  );
});

test("A11yCoreBuilder: a frames(true) result goes to @surea11y/core's SARIF report with every frame's findings", async () => {
  const { renderSarifReport } = require('@surea11y/core/sarif');
  await browser.url(dataUrl(
    '<html lang="en"><head><title>t</title></head><body><img src="top.png">' +
    '<iframe title="Ad" srcdoc="<html lang=en><head><title>f</title></head><body><img src=ad.png></body></html>"></iframe></body></html>'
  ));
  await waitForFrames(1);
  const results = await new A11yCoreBuilder({ browser }).frames(true).withRules('img-alt-present').analyze();
  assert.strictEqual(results.frames.length, 1);
  const run = JSON.parse(renderSarifReport(results)).runs[0];
  const failures = run.results.filter((r) => r.ruleId === 'img-alt-present' && r.level === 'error');
  assert.strictEqual(failures.length, 2, JSON.stringify(failures.map((r) => r.locations)));
  const notices = (run.invocations || []).flatMap((i) => i.toolExecutionNotifications || []);
  assert.deepStrictEqual(notices.map((n) => n.message.text), [], 'no frame reported as not scanned');
});

// --- @surea11y/core 1.12 -------------------------------------------------------------

// Web components that keep their ElementInternals in a private field, where
// no script but the internals hook can read them: one names itself and sets
// its state, one is a switch only through its internals, with no name, and
// one is the same switch named through its internals.
const COMPONENTS_SCRIPT = `<script>
customElements.define('x-check', class extends HTMLElement {
  #i; constructor() { super(); this.#i = this.attachInternals(); this.#i.ariaLabel = 'Subscribe'; this.#i.ariaChecked = 'false'; }
});
customElements.define('x-toggle', class extends HTMLElement {
  #i; constructor() { super(); this.#i = this.attachInternals(); this.#i.role = 'switch'; }
});
customElements.define('x-named-toggle', class extends HTMLElement {
  #i; constructor() { super(); this.#i = this.attachInternals(); this.#i.role = 'switch'; this.#i.ariaLabel = 'Dark mode'; }
});
</script>`;

function componentPage(body) {
  return 'data:text/html,' + encodeURIComponent(
    `<!doctype html><html lang="en"><head><title>t</title>${COMPONENTS_SCRIPT}</head><body><main><h1>Hi</h1>${body}</main></body></html>`
  );
}

function srcdoc(html) {
  return html.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function outcomeOf(result, ruleId) {
  const check = result.checksResults.find((r) => r.ruleId === ruleId);
  return check ? check.outcome : undefined;
}

// The hook stays installed for the rest of a session, so these tests open
// sessions of their own rather than use the shared one.
async function ownSession({ bidi }) {
  const capabilities = { ...CAPS.capabilities };
  if (bidi) delete capabilities['wdio:enforceWebDriverClassic'];
  return remote({ ...CAPS, capabilities });
}

test('A11yCoreBuilder: wcagLevel() reaches the engine: a contrast check at AA reports 1.4.3 and no 1.4.6', async () => {
  await browser.url('data:text/html,<html lang="en"><head><title>t</title></head><body><main><h1>Hi</h1><p>Text</p></main></body></html>');
  const results = await new A11yCoreBuilder({ browser }).withRules('contrast-computable').wcagLevel('aa').analyze();
  assert.strictEqual(results.engine.wcagLevel, 'AA');
  assert.deepStrictEqual(results.rulesResults.map((r) => r.ruleId), ['wcag-1.4.3-contrast-minimum']);
  assert.deepStrictEqual(results.checksResults.map((r) => r.ruleId), ['contrast-computable']);
});

test('A11yCoreBuilder: a scan under forced colors emulated through the DevTools protocol records engine.environment.forcedColors', async () => {
  await browser.url('data:text/html,<html lang="en"><head><title>t</title></head><body><main><h1>Hi</h1></main></body></html>');
  try {
    await browser.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
    const results = await new A11yCoreBuilder({ browser }).withRules('contrast-minimum').analyze();
    assert.strictEqual(results.engine.environment.forcedColors, 'active');
  } finally {
    await browser.sendCommand('Emulation.setEmulatedMedia', { features: [] });
  }
  const plain = await new A11yCoreBuilder({ browser }).withRules('contrast-minimum').analyze();
  assert.strictEqual(plain.engine.environment.forcedColors, 'none');
});

test('A11yCoreBuilder.installInternalsHook(): in a BiDi session, a component named through private internals passes, in every frame', async () => {
  const session = await ownSession({ bidi: true });
  try {
    assert.strictEqual(await A11yCoreBuilder.installInternalsHook(session), 'bidi');
    const inner = `<!doctype html><html lang="en"><head><title>f</title>${COMPONENTS_SCRIPT}</head><body><x-check role="checkbox"></x-check></body></html>`;
    await session.url(componentPage(`<x-check role="checkbox"></x-check><iframe title="Form" srcdoc="${srcdoc(inner)}"></iframe>`));
    await session.pause(800);
    const results = await new A11yCoreBuilder({ browser: session }).frames(true).analyze();
    assert.strictEqual(results.frames.length, 1);
    for (const frame of [results.topFrame, ...results.frames]) {
      assert.strictEqual(frame.engine.environment.internalsHook, 'early', frame.url);
      assert.strictEqual(outcomeOf(frame, 'binary-control-name-present'), 'pass', frame.url);
    }
    assert.strictEqual(outcomeOf(results.topFrame, 'aria-required-attr'), 'pass');
  } finally {
    await session.deleteSession();
  }
});

test('A11yCoreBuilder.installInternalsHook(): in a classic session, Chrome gets it through the DevTools protocol, and a switch set only through internals is checked as one', async () => {
  await browser.url(componentPage('<x-toggle></x-toggle>'));
  const before = await new A11yCoreBuilder({ browser }).withRules('binary-control-name-present').analyze();
  assert.strictEqual(outcomeOf(before, 'binary-control-name-present'), 'notApplicable', 'without the hook the role is not seen');
  assert.strictEqual(before.engine.environment.internalsHook, undefined);

  const session = await ownSession({ bidi: false });
  try {
    assert.strictEqual(await A11yCoreBuilder.installInternalsHook(session), 'cdp');
    await session.url(componentPage('<x-toggle></x-toggle>'));
    const unnamed = await new A11yCoreBuilder({ browser: session }).withRules('binary-control-name-present').analyze();
    assert.strictEqual(unnamed.engine.environment.internalsHook, 'early');
    assert.strictEqual(outcomeOf(unnamed, 'binary-control-name-present'), 'fail');

    await session.url(componentPage('<x-named-toggle></x-named-toggle><x-check role="checkbox"></x-check>'));
    const named = await new A11yCoreBuilder({ browser: session }).withRules('binary-control-name-present').analyze();
    assert.strictEqual(outcomeOf(named, 'binary-control-name-present'), 'pass');
  } finally {
    await session.deleteSession();
  }
});

test('A11yCoreBuilder.installInternalsHook() rejects a session with no before-load script', async () => {
  // A classic session on a browser with no DevTools protocol.
  const classic = { isBidi: false, execute() {} };
  await assert.rejects(() => A11yCoreBuilder.installInternalsHook(classic), /no way to run a script before the page loads/);
  for (const bad of [undefined, null, {}]) {
    await assert.rejects(() => A11yCoreBuilder.installInternalsHook(bad), TypeError);
  }
});

test('A11yCoreBuilder: without the hook, analyze() says once per scan that it would let the engine read those components', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (msg) => { warnings.push(String(msg)); });
  const inner = `<!doctype html><html lang="en"><head><title>f</title>${COMPONENTS_SCRIPT}</head><body><x-check role="checkbox"></x-check></body></html>`;
  await browser.url(componentPage(`<x-check role="checkbox"></x-check><iframe title="Form" srcdoc="${srcdoc(inner)}"></iframe>`));
  await waitForFrames(1, 500);
  await new A11yCoreBuilder({ browser }).frames(true).analyze();
  const notes = warnings.filter((w) => /custom element was asked about/.test(w));
  assert.strictEqual(notes.length, 1, JSON.stringify(warnings));
  assert.match(notes[0], /^@surea11y\/webdriverio \(data:text\/html,.*installInternalsHook\(\)/);
});

// --- @surea11y/core 1.14: steps for questions, the listener and live-region hooks

function htmlPage(body, head = '') {
  return 'data:text/html,' + encodeURIComponent(
    `<!doctype html><html lang="en"><head><title>t</title>${head}</head><body><main><h1>Hi</h1>${body}</main></body></html>`
  );
}

test('A11yCoreBuilder: a question in the result says how to answer it, and formatFailures() lists it after the failures', async () => {
  await browser.url(htmlPage('<h2>Heading</h2><img src="a.png">'));
  const results = await new A11yCoreBuilder({ browser }).withRules(['heading-quality', 'img-alt-present']).analyze();
  const [question] = results.checksResults.find((r) => r.ruleId === 'heading-quality').occurrences;
  assert.strictEqual(question.lean.toward, 'fail');
  assert.ok(question.howToCheck.steps.length, 'the steps the in-page engine leaves out are added');
  const text = formatFailures(results, { howToCheck: true });
  assert.match(text, /^1\) img-alt-present \(serious\): /);
  assert.match(text, /\n2\) heading-quality \(\w+, likely fails\): /);
  assert.match(text, /\n {3}How to check:\n {5}1\. /);
});

const SCRIPTED_BUTTON =
  '<div role="button" tabindex="0" class="save">Save</div>' +
  '<script>document.querySelector(".save").addEventListener("click", () => {});</script>';

test('A11yCoreBuilder.installListenerHook(): in a classic session, a button given its click listener from script is judged with it, and not without', async () => {
  await browser.url(htmlPage(SCRIPTED_BUTTON));
  const before = await new A11yCoreBuilder({ browser }).withRules('click-handler-keyboard-operable').analyze();
  assert.strictEqual(before.engine.environment.listenerHook, undefined);
  assert.notStrictEqual(outcomeOf(before, 'click-handler-keyboard-operable'), 'fail', 'without the hook the listener is not seen');

  const session = await ownSession({ bidi: false });
  try {
    assert.strictEqual(await A11yCoreBuilder.installListenerHook(session), 'cdp');
    await session.url(htmlPage(SCRIPTED_BUTTON));
    const after = await new A11yCoreBuilder({ browser: session }).withRules('click-handler-keyboard-operable').analyze();
    assert.strictEqual(after.engine.environment.listenerHook, 'early');
    assert.strictEqual(outcomeOf(after, 'click-handler-keyboard-operable'), 'fail');
    const [found] = after.checksResults[0].occurrences;
    assert.strictEqual(found.data.details.reasonCode, 'CLICK_HANDLER_NO_KEY_LISTENER');
  } finally {
    await session.deleteSession();
  }
});

test('A11yCoreBuilder.installListenerHook(): in a BiDi session, it is installed in every frame', async () => {
  const session = await ownSession({ bidi: true });
  try {
    assert.strictEqual(await A11yCoreBuilder.installListenerHook(session), 'bidi');
    const inner = `<!doctype html><html lang="en"><head><title>f</title></head><body>${SCRIPTED_BUTTON}</body></html>`;
    await session.url(htmlPage(`${SCRIPTED_BUTTON}<iframe title="Form" srcdoc="${srcdoc(inner)}"></iframe>`));
    await session.pause(800);
    const results = await new A11yCoreBuilder({ browser: session }).withRules('click-handler-keyboard-operable').frames(true).analyze();
    assert.strictEqual(results.frames.length, 1);
    for (const frame of [results.topFrame, ...results.frames]) {
      assert.strictEqual(frame.engine.environment.listenerHook, 'early', frame.url);
      assert.strictEqual(outcomeOf(frame, 'click-handler-keyboard-operable'), 'fail', frame.url);
    }
  } finally {
    await session.deleteSession();
  }
});

test('A11yCoreBuilder.announcements(): what the top-level page\'s live regions were given, each with its region, and null without the hook', async () => {
  await browser.url(htmlPage('<div id="status" aria-live="polite"></div>'));
  assert.strictEqual(await A11yCoreBuilder.announcements(browser), null);

  const session = await ownSession({ bidi: false });
  try {
    assert.strictEqual(await A11yCoreBuilder.installLiveRegionHook(session), 'cdp');
    await session.url(htmlPage('<div id="status" aria-live="polite"></div><button>Save</button><iframe title="Ad" srcdoc="<p>Ad</p>"></iframe>'));
    await session.execute(() => { document.getElementById('status').textContent = 'Saved'; });
    // Read from inside a frame: announcements() reads the top-level page.
    await session.switchFrame(await session.$('iframe'));
    const said = await A11yCoreBuilder.announcements(session);
    assert.deepStrictEqual(said.map((a) => [a.text, a.politeness, a.selector]), [['Saved', 'polite', '#status']]);
    assert.strictEqual(await session.execute(() => window === window.top), true, 'the browser is left at the top-level page');
    const results = await new A11yCoreBuilder({ browser: session }).withRules('live-region-announcements').analyze();
    assert.strictEqual(results.engine.environment.liveRegionHook, 'early');
  } finally {
    await session.deleteSession();
  }
});

test('A11yCoreBuilder: the listener and live-region hooks install as the internals hook does, and reject what it rejects', async () => {
  const core = require('@surea11y/core');
  for (const method of ['installListenerHook', 'installLiveRegionHook']) {
    for (const bad of [undefined, null, {}]) {
      await assert.rejects(() => A11yCoreBuilder[method](bad), (e) => e instanceof TypeError && e.message.includes(method));
    }
    const classic = { isBidi: false, execute() {} };
    await assert.rejects(() => A11yCoreBuilder[method](classic), new RegExp(`${method}\\(\\): this session has no way to run a script before the page loads`));
  }
  const sent = [];
  const cdp = { isBidi: false, execute() {}, sendCommandAndGetResult: async (command, params) => { sent.push([command, params.source]); } };
  assert.strictEqual(await A11yCoreBuilder.installListenerHook(cdp), 'cdp');
  assert.strictEqual(await A11yCoreBuilder.installLiveRegionHook(cdp), 'cdp');
  assert.deepStrictEqual(sent, [
    ['Page.addScriptToEvaluateOnNewDocument', core.listenerHookScript()],
    ['Page.addScriptToEvaluateOnNewDocument', core.liveRegionHookScript()]
  ]);
  const scripts = [];
  const bidi = { isBidi: true, execute() {}, addInitScript: async (fn) => { scripts.push(String(fn)); } };
  assert.strictEqual(await A11yCoreBuilder.installLiveRegionHook(bidi), 'bidi');
  assert.ok(scripts[0].includes(core.liveRegionHookScript()), 'the script goes in a function, as addInitScript() takes it');
});

test('A11yCoreBuilder.announcements() checks its options before reading the page', async () => {
  const fake = { execute() { throw new Error('not reached'); }, switchFrame() {} };
  await assert.rejects(() => A11yCoreBuilder.announcements(fake, { behindModal: true }), /no option named "behindModal"/);
  await assert.rejects(() => A11yCoreBuilder.announcements(fake, { includeBehindModal: 'yes' }), TypeError);
});

test('A11yCoreBuilder: plannedChecks() and plannedCriteria() list what analyze() then reports', async () => {
  await browser.url('data:text/html,<html lang="en"><head><title>t</title></head><body><main><h1>Hi</h1><img src="a.png"></main></body></html>');
  const builder = new A11yCoreBuilder({ browser }).withWcag('2.2', 'AA');
  const results = await builder.analyze();
  const ids = (list, key) => list.map((e) => e[key]).sort();
  assert.deepStrictEqual(ids(builder.plannedChecks(), 'ruleId'), ids(results.checksResults, 'ruleId'));
  assert.deepStrictEqual(ids(builder.plannedCriteria(), 'id'), ids(results.rulesResults, 'ruleId'));
});

// A region added with its text already in it is commonly not announced:
// with the live-region hook the scan asks about it, in a BiDi session too.
const LIVE_REGIONS = '<div id="status" role="status"></div><div id="toasts"></div>';

test('A11yCoreBuilder.installLiveRegionHook(): in a BiDi session, a region added with its text is asked about, and announcements() lists only what a shown region was given', async () => {
  const session = await ownSession({ bidi: true });
  try {
    assert.strictEqual(await A11yCoreBuilder.installLiveRegionHook(session), 'bidi');
    await session.url(htmlPage(LIVE_REGIONS));
    await session.execute(() => { document.getElementById('status').textContent = 'Saved'; });
    await session.execute(() => { document.getElementById('toasts').innerHTML = '<div role="status">Copied</div>'; });
    const said = await A11yCoreBuilder.announcements(session);
    assert.deepStrictEqual(said.map((a) => [a.text, a.politeness, a.selector]), [['Saved', 'polite', '#status']]);

    const results = await new A11yCoreBuilder({ browser: session }).withRules('live-region-announcements').analyze();
    assert.strictEqual(results.engine.environment.liveRegionHook, 'early');
    const check = results.checksResults.find((r) => r.ruleId === 'live-region-announcements');
    assert.deepStrictEqual(
      check.occurrences.map((o) => [o.data.details.reasonCode, o.data.details.text]),
      [['LIVE_REGION_INSERTED_WITH_CONTENT', 'Copied']]
    );
  } finally {
    await session.deleteSession();
  }
});

test('A11yCoreBuilder: without the listener hook, analyze() says once per scan which findings it would have decided', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (msg) => { warnings.push(String(msg)); });
  await browser.url(htmlPage('<div role="button" tabindex="0" onclick="void save()">Save</div>'));
  await new A11yCoreBuilder({ browser }).withRules('click-handler-keyboard-operable').analyze();
  const notes = warnings.filter((w) => /were judged without seeing the listeners|was judged without seeing the listeners/.test(w));
  assert.strictEqual(notes.length, 1, JSON.stringify(warnings));
  assert.match(notes[0], /installListenerHook\(\)/);
});

// Reads well in the light scheme; in the dark one its text is #444 on #222.
const DARK_CONTRAST = 'data:text/html,' + encodeURIComponent(
  '<!doctype html><html lang="en"><head><title>t</title><style>' +
  'body { color: #111; background: #fff } ' +
  '@media (prefers-color-scheme: dark) { body { color: #444; background: #222 } }' +
  '</style></head><body><main><h1>Hi</h1><p id="note">Read me</p></main></body></html>'
);
const isDark = (b) => b.execute(() => window.matchMedia('(prefers-color-scheme: dark)').matches);

test('A11yCoreBuilder.conditions(): a failure only in dark mode fails the merged result, labelled, and the page is put back, in classic and BiDi sessions', async () => {
  for (const bidi of [false, true]) {
    const how = bidi ? 'BiDi' : 'classic';
    const session = await ownSession({ bidi });
    try {
      // Light to start with, whatever the machine's own scheme.
      await session.sendCommandAndGetResult('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      await session.url(DARK_CONTRAST);
      const before = await session.execute(() => window.innerWidth);
      const results = await new A11yCoreBuilder({ browser: session })
        .withRules('contrast-minimum')
        .conditions([{ colorScheme: 'dark' }, { width: 320 }])
        .analyze();
      const check = results.checksResults.find((r) => r.ruleId === 'contrast-minimum');
      assert.strictEqual(check.outcome, 'fail', how);
      assert.ok(check.occurrences.length > 0, how);
      for (const o of check.occurrences) assert.deepStrictEqual(o.conditions, ['dark'], how);
      assert.deepStrictEqual(
        results.conditionRuns.map((r) => [r.condition, r.environment.colorScheme]),
        [['default', 'light'], ['dark', 'dark'], ['width 320', 'light']],
        how
      );
      assert.strictEqual(results.conditionRuns[2].environment.viewport.width, 320, how);
      assert.strictEqual(await session.execute(() => window.innerWidth), before, how);
      assert.strictEqual(await isDark(session), false, how);
    } finally {
      await session.deleteSession();
    }
  }
});

test('A11yCoreBuilder.conditions(): a dark scheme the caller emulated stays dark, and a width-only condition scans in it', async () => {
  await browser.url(DARK_CONTRAST);
  await browser.sendCommandAndGetResult('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  try {
    const results = await new A11yCoreBuilder({ browser })
      .withRules('contrast-minimum')
      .conditions([{ colorScheme: 'light' }, { width: 320 }])
      .analyze();
    assert.deepStrictEqual(
      results.conditionRuns.map((r) => [r.condition, r.environment.colorScheme]),
      [['default', 'dark'], ['light', 'light'], ['width 320', 'dark']]
    );
    assert.strictEqual(await isDark(browser), true);
  } finally {
    await browser.sendCommandAndGetResult('Emulation.setEmulatedMedia', { features: [] });
  }
});

test('A11yCoreBuilder.conditions(): without the DevTools protocol, a color scheme is refused before any scan and a width resizes the window', async () => {
  let scripts = 0;
  const sizes = [];
  const fake = {
    isChromium: false,
    execute: async () => { scripts += 1; return { width: 1000, height: 700, dark: false }; },
    getWindowSize: async () => ({ width: 1016, height: 800 }),
    setWindowSize: async (width, height) => { sizes.push([width, height]); }
  };
  const dark = new A11yCoreBuilder({ browser: fake }).conditions([{ colorScheme: 'dark' }]);
  await assert.rejects(dark._scanUnderConditions(async () => ({ checksResults: [] }), dark._conditionDriver()), /a colorScheme needs Chrome or Edge/);
  assert.strictEqual(scripts, 0);
  const narrow = new A11yCoreBuilder({ browser: fake }).conditions([{ width: 320 }]);
  await narrow._scanUnderConditions(async () => ({ checksResults: [] }), narrow._conditionDriver());
  assert.deepStrictEqual(sizes, [[336, 800], [1016, 800]]);
});

test('A11yCoreBuilder.conditions(): checks its list, and refuses frames(true) beside it', async () => {
  const builder = new A11yCoreBuilder({ browser: { execute() {}, async switchFrame() {} } });
  assert.throws(() => builder.conditions([{ colorScheme: 'sepia' }]), TypeError);
  await assert.rejects(builder.conditions([{ width: 320 }]).frames(true).analyze(), /can't be combined yet/);
});

// How .frames(true) reads inert, modal-covered and slotted frames as core
// does needs binding-base's inheritFrameReading and a core that takes
// engineOptions.embeddedInert.
const FRAME_INERT = (() => {
  if (typeof require('@surea11y/binding-base').inheritFrameReading !== 'function') {
    return 'needs a binding-base that reads inert frames';
  }
  try {
    require('@surea11y/core/testing').runa11yCoreOnHtml('<p>x</p>', {
      engineOptions: { embeddedInert: true, strictOptions: true },
      runOnly: ['img-alt-present']
    });
    return false;
  } catch {
    return 'needs a core that takes embeddedInert';
  }
})();

// A frame under inert, one slotted into a component whose slot is under
// aria-hidden, one an open modal dialog covers, and one in the dialog.
const INERT_FRAMES_PAGE = (() => {
  const frame = (id) => `<iframe title="${id}" srcdoc="<html lang=en><title>${id}</title><img src=a.png>"></iframe>`;
  return '<!doctype html><html lang="en"><head><title>Frames</title></head><body><main>' +
    `<div inert>${frame('inert')}</div><x-wrap>${frame('slotted')}</x-wrap>${frame('covered')}` +
    `<dialog id="d"><p>Cookies?</p>${frame('in-dialog')}</dialog></main>` +
    '<script>document.querySelector("x-wrap").attachShadow({mode:"open"}).innerHTML=' +
    '\'<div aria-hidden="true"><slot></slot></div>\';document.getElementById("d").showModal();</script>' +
    '</body></html>';
})();

// With the dialog open, only the frame in it is scanned: the browser makes
// everything else inert.
function assertModalFramesRead(results) {
  assert.deepStrictEqual(results.frames.map((f) => f.title || f.error), ['in-dialog']);
}

// With it closed, the frame under inert, and the one slotted under
// aria-hidden, are scanned as such, and the one it covered as it is.
function assertInertFramesRead(results) {
  const titles = results.frames.map((f) => f.title || f.error);
  assert.deepStrictEqual([...titles].sort(), ['covered', 'inert', 'slotted'], JSON.stringify(titles));
  const img = (title) => results.frames.find((f) => f.title === title).checksResults.find((r) => r.ruleId === 'img-alt-present');
  assert.notStrictEqual(img('inert') && img('inert').outcome, 'fail', 'a name is no rule of inert content');
  assert.notStrictEqual(img('slotted') && img('slotted').outcome, 'fail', 'aria-hidden around the slot reaches the slotted frame');
  assert.strictEqual(img('covered').outcome, 'fail', 'with the dialog closed, the frame is the page people reach');
}

test('A11yCoreBuilder: frames(true) leaves out a frame behind an open modal dialog, and scans one under inert, or slotted under aria-hidden, as such', { skip: FRAME_INERT }, async () => {
  await browser.url('data:text/html,' + encodeURIComponent(INERT_FRAMES_PAGE));
  await browser.waitUntil(() => browser.execute(
    () => [...document.querySelectorAll('iframe')].every((f) => f.contentDocument && f.contentDocument.title)
  ), { timeout: 10000, interval: 100 });
  assertModalFramesRead(await new A11yCoreBuilder({ browser }).frames(true).analyze());
  await browser.execute(() => document.getElementById('d').close());
  assertInertFramesRead(await new A11yCoreBuilder({ browser }).frames(true).analyze());
});

// Frame "a" removes frame "b" from the page while it is scanned: "b" is
// reported as not scanned, named by its address.
const DETACH_PAGE = 'data:text/html,' + encodeURIComponent(
  '<!doctype html><html lang="en"><head><title>t</title></head><body>' +
  '<iframe id="a" srcdoc="<html lang=en><title>a</title><p>a</p>"></iframe>' +
  '<iframe id="b" src="about:blank#b"></iframe></body></html>'
);
const REMOVE_B = {
  id: 'remove-frame-b',
  meta: { title: 'Removes frame b', tags: ['custom'] },
  runInPage: function (ctx) {
    if (ctx.document.title === 'a') {
      const b = ctx.document.defaultView.parent.document.getElementById('b');
      if (b) b.remove();
    }
    return { outcome: 'notApplicable', occurrences: [] };
  }
};

test('A11yCoreBuilder: frames(true) names a frame removed mid-scan by its address', async () => {
  await browser.url(DETACH_PAGE);
  await waitForFrames(2, 300);
  const results = await new A11yCoreBuilder({ browser }).withRules(['img-alt-present', 'remove-frame-b']).withCustomRules(REMOVE_B).frames(true).analyze();
  const gone = results.frames.find((f) => f.error);
  assert.ok(gone, JSON.stringify(results.frames.map((f) => f.url)));
  assert.strictEqual(gone.url, 'about:blank#b');
});
