// What every journey starts from. Import `test` and `expect` from here, not
// from '@playwright/test'.

import { test as base } from '@playwright/test';

export { expect } from '@playwright/test';

const LOCAL_HOSTS = ['localhost', '127.0.0.1'];

export const test = base.extend({
  // The app loads its fonts from Google and asks GitHub for the latest release.
  // A journey must give the same result without either, so nothing leaves this machine.
  context: async ({ context }, use) => {
    await context.route(
      (url) => !LOCAL_HOSTS.includes(url.hostname),
      (route) => route.abort(),
    );
    await use(context);
  },
});
