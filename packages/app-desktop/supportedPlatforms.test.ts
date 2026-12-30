import { readFile } from 'fs/promises';
import { join } from 'path';
import * as semver from 'semver';
import { PlatformRequirements, supportedPlatformsAssetName } from './tools/supportedPlatformsAssetName';

// Released clients use this information to decide which updates to offer, so mistakes can't be fixed by
// later client changes.
describe('supportedPlatforms', () => {
	const readSupportedPlatforms = async () => {
		const data: Record<string, PlatformRequirements> = JSON.parse(await readFile(join(__dirname, 'supported-platforms.json'), 'utf8'));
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

	// Released clients depend on this format. If this fails, fix the generator rather than the expected name.
	test('should generate a name that released clients can parse', () => {
		expect(supportedPlatformsAssetName({
			'// ': {},
			darwin: { minOsVersion: '12.0.0', arch: ['x64', 'arm64'] },
			linux: {},
		})).toBe(
			// cSpell:disable-next-line
			'supported-platforms_darwin-min12.0.0-Ax64-Aarm64_linux.json',
		);
	});

	test('should use known fields, strict semver for minimum OS versions and known architectures', async () => {
		const knownArchitectures = ['x64', 'ia32', 'arm64'];
		for (const requirements of Object.values(await readSupportedPlatforms())) {
			expect(['minOsVersion', 'arch']).toEqual(expect.arrayContaining(Object.keys(requirements)));
			if (requirements.minOsVersion !== undefined) {
				expect(semver.valid(requirements.minOsVersion)).toBe(requirements.minOsVersion);
			}
			for (const arch of requirements.arch ?? []) {
				expect(knownArchitectures).toContain(arch);
			}
		}
	});
});
