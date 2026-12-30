import { resourceMetadataExtension } from '../constants';
import shim from '../../../shim';
import * as yaml from 'js-yaml';
import { ResourceEntity } from '../../database/types';
import { basename, extname } from 'path';
import debugLogger from './debugLogger';
import isItemId from '../../../models/utils/isItemId';
import { fromFilename as mimeFromFilename } from '../../../mime-utils';

const metadataFromFilename = (filename: string) => {
	const extension = extname(filename);
	const result: ResourceEntity = {
		filename,
		title: filename.substring(0, filename.length - extension.length),
		// Internally, file_extension should not have a leading ".". Otherwise, the dot will
		// be repeated when saving.
		file_extension: extension.replace(/^\./, ''),
	};

	// If unknown, omit the type to avoid replacing the type stored in Joplin (e.g. if detected from the file's content).
	const mime = mimeFromFilename(filename);
	if (mime) {
		result.mime = mime;
	}
	return result;
};

const loadResourceMetadata = async (resourcePath: string): Promise<ResourceEntity> => {
	const metadataPath = `${resourcePath}${resourceMetadataExtension}`;
	let filename = basename(resourcePath);

	if (!await shim.fsDriver().exists(metadataPath)) {
		debugLogger.debug('Couldn\'t find metadata at path', metadataPath);
		return metadataFromFilename(filename);
	}

	const metadataString = await shim.fsDriver().readFile(metadataPath, 'utf8');
	const metadata = yaml.load(metadataString);
	if (typeof metadata !== 'object') {
		throw new Error('Wrong resource metadata format. Expected YAML object.');
	}

	if (!('id' in metadata) || typeof metadata.id !== 'string') {
		throw new Error('Expected metadata.id to be a string');
	}

	// See needsBinExtension
	if ('file_extension' in metadata && filename.endsWith(`.${metadata.file_extension}.bin`)) {
		filename = filename.substring(0, filename.length - '.bin'.length);
	}
	const result = metadataFromFilename(filename);

	if (isItemId(metadata.id)) {
		result.id = metadata.id;
	}

	if ('title' in metadata) {
		result.title = `${metadata.title}`;
	}

	if ('ocr_text' in metadata) {
		result.ocr_text = `${metadata.ocr_text}`;
	}

	debugLogger.debug('Loaded metadata', result);
	return result;
};

export default loadResourceMetadata;
