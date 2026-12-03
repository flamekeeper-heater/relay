import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Tests run inside workerd with the Worker and its Durable Object from wrangler.jsonc. The relay's
// own log lines show only for failing tests. Dummy APNs and FCM secrets make push available. No
// test reaches Apple or Google: pushes go through a fake sender, or the sender's fetch is a fake.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: { bindings: { APNS_KEY_P8: 'test-key', APNS_KEY_ID: 'TESTKEYID0', APNS_TEAM_ID: 'TESTTEAM00', FCM_SERVICE_ACCOUNT: 'test-account' } },
    }),
  ],
  test: { silent: 'passed-only' },
});
