import { test as base, expect } from '@playwright/test';

/* The suite's own `test`: Playwright's, with Google Fonts answered by an
   empty stylesheet. The page links them render-blocking, and fetching them
   cost every page load about 160 ms (a third of it) for type no test looks
   at. A test that opens its own context (browser.newContext) still gets
   the real thing. */
export const test = base.extend({
  context: async ({ context }, use) => {
    await context.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, r =>
      r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
    await use(context);
  },
});
export { expect };
