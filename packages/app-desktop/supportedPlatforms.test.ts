import { readFile } from 'fs/promises';
import { join } from 'path';
import * as semver from 'semver';

interface PlatformRequirements {
	minOsVersion?: string;
	arch?: string[];
}

// Released clients read this file to decide which updates to offer, so an invalid file can't be fixed
// by later client changes.
describe('supportedPlatforms', () => {
	const readSupportedPlatforms = async (): Promise<Record<string, PlatformRequirements>> => {
		const data = JSON.parse(await readFile(join(__dirname, 'supported-platforms.json'), 'utf8'));
		const withCommentsRemoved = Object.fromEntries(
			Object.entries(data)
				.filter(([key, _value]) => !key.startsWith('//')),
		);
		return withCommentsRemoved;
	};

	test('should list every platform that releases are built for', async () => {
		const platforms = Object.keys(await readSupportedPlatforms());
		expect(platforms.sort()).toEqual(['darwin', 'linux', 'win32']);
	});

	test('should use strict semver for minimum OS versions and known architectures', async () => {
		const knownArchitectures = ['x64', 'ia32', 'arm64'];
		for (const requirements of Object.values(await readSupportedPlatforms())) {
			if (requirements.minOsVersion !== undefined) {
				expect(semver.valid(requirements.minOsVersion)).toBe(requirements.minOsVersion);
			}
			for (const arch of requirements.arch ?? []) {
				expect(knownArchitectures).toContain(arch);
			}
		}
	});
});
