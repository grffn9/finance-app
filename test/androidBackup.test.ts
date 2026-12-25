// @vitest-environment jsdom
// jsdom is only here for its XML parser.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const main = join(import.meta.dirname, '..', 'mobile', 'android', 'app', 'src', 'main');
const readXml = (...path: string[]) =>
  new DOMParser().parseFromString(readFileSync(join(main, ...path), 'utf8'), 'application/xml');

const application = () => readXml('AndroidManifest.xml').querySelector('manifest > application')!;

// Android backs each of these up separately, so excluding `root` does not cover the others.
const ALL_DOMAINS = [
  'root', 'file', 'database', 'sharedpref', 'external',
  'device_root', 'device_file', 'device_database', 'device_sharedpref',
].sort();

// The app's WebView storage holds the server address and a login token.
describe('Android backup of the mobile app', () => {
  it('is turned off in the manifest', () => {
    expect(application().getAttribute('android:allowBackup')).toBe('false');
  });

  // From Android 12, allowBackup="false" alone may still allow phone-to-phone transfers.
  it.each(['cloud-backup', 'device-transfer'])('excludes all app data from %s on Android 12 and later', (mode) => {
    const resource = application().getAttribute('android:dataExtractionRules');
    expect(resource).toMatch(/^@xml\/\w+$/);
    const rules = readXml('res', 'xml', `${resource!.slice('@xml/'.length)}.xml`);

    const section = rules.querySelector(`data-extraction-rules > ${mode}`);
    expect(section).not.toBeNull();
    expect(section!.querySelectorAll('include')).toHaveLength(0);
    const excluded = [...section!.querySelectorAll('exclude[path="."]')].map((e) => e.getAttribute('domain'));
    expect(excluded.sort()).toEqual(ALL_DOMAINS);
  });
});
