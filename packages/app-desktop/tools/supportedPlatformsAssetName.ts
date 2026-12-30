export interface PlatformRequirements {
	minOsVersion?: string;
	arch?: string[];
}

// Released clients parse this asset name, since it's included in the update check network request.
// Changes to this format **must** be backwards compatible:
// - Old Joplin clients ignore unknown fields.
// - New fields must not match /^A/ or /^min\d/.
export const supportedPlatformsAssetName = (platforms: Record<string, PlatformRequirements>) => {
	const segments = Object.entries(platforms)
		.filter(([name]) => !name.startsWith('//'))
		.map(([name, { minOsVersion, arch = [] }]) => [
			name,
			...(minOsVersion ? [`min${minOsVersion}`] : []),
			...arch.map(architecture => `A${architecture}`),
		].join('-'));

	return `${['supported-platforms', ...segments].join('_')}.json`;
};
