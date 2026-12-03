// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import manifest, { buildBrowserSpecificSettings } from './manifest';

test('shipped manifest uses the package version and carries no upstream admin address', () => {
  assert.equal(manifest.version_name, `v${manifest.version}`);
  assert.ok(!JSON.stringify(manifest).includes('admin@mcpsuperassistant.ai'));
});

test('telemetry-free manifest requests neither analytics host nor alarms permission', () => {
  assert.ok(!manifest.host_permissions.includes('*://*.google-analytics.com/*'));
  assert.ok(!manifest.permissions.includes('alarms'));
});

test('Chrome builds omit browser_specific_settings entirely', () => {
  assert.deepEqual(buildBrowserSpecificSettings(false), {});
});

test('Firefox builds keep a valid project-owned gecko id without the upstream address', () => {
  const settings = buildBrowserSpecificSettings(true);
  const gecko = settings.browser_specific_settings?.gecko;
  assert.ok(gecko, 'gecko settings must be present for Firefox builds');
  assert.equal(gecko.id, 'mcp-superassistant-g@andrewngcanton-gif.github.io');
  assert.match(gecko.id, /^[^@\s]+@[^@\s]+$/);
  assert.deepEqual(gecko.data_collection_permissions, { required: ['none'] });
  assert.ok(!JSON.stringify(settings).includes('mcpsuperassistant.ai'));
});
