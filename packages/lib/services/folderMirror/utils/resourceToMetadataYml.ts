import { ResourceEntity } from '../../database/types';
import * as yaml from 'js-yaml';
import { extname } from 'path';

const hasAddedBinExtension = (resource: ResourceEntity, mirroredName: string) => {
	const originalExtension = resource.file_extension || extname(resource.filename ?? '');
	return mirroredName.endsWith('.bin') && originalExtension.replace(/^\./, '').toLowerCase() !== 'bin';
};

const resourceToMetadataYml = (resource: ResourceEntity, mirroredName: string) => {
	const result: Partial<ResourceEntity> = {};

	result.id = resource.id;
	if ('title' in resource) {
		result.title = resource.title;
	}
	if (resource.ocr_text) {
		result.ocr_text = resource.ocr_text;
	}
	// Allows loadResourceMetadata to restore the original name. Don't use needsBinExtension here: Its result can change
	// after the file is written (e.g. if the user allows the extension).
	if (hasAddedBinExtension(resource, mirroredName)) {
		result.file_extension = extname(mirroredName.replace(/\.bin$/, '')).replace(/^\./, '');
	}

	const fieldOrder = ['title', 'id', 'file_extension', 'ocr_text'];
	return yaml.dump(result, { sortKeys: (a, b) => fieldOrder.indexOf(a) - fieldOrder.indexOf(b) });
};

export default resourceToMetadataYml;
