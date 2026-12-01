import fs from 'node:fs';
import { execSync } from 'node:child_process';

const manifestPath = 'dist-firefox/manifest.json';

if (!process.env.WEB_EXT_API_KEY || !process.env.WEB_EXT_API_SECRET) {
  console.error('Missing WEB_EXT_API_KEY or WEB_EXT_API_SECRET in environment or .env');
  process.exit(1);
}

if (!fs.existsSync(manifestPath)) {
  console.error(`Not found: ${manifestPath}. Run "pnpm build:firefox" first.`);
  process.exit(1);
}

if (process.env.GECKO_ID) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.browser_specific_settings ??= {};
  manifest.browser_specific_settings.gecko ??= {};
  manifest.browser_specific_settings.gecko.id = process.env.GECKO_ID;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Updated gecko.id -> ${process.env.GECKO_ID}`);
}

execSync(
  'pnpm dlx web-ext sign --source-dir dist-firefox --artifacts-dir dist-zip --channel unlisted',
  { stdio: 'inherit' },
);