import { join } from 'path';
import Logger from '@joplin/utils/Logger';
import shim from '../../../shim';
import { folderInfoFileName } from './folderInfo';

const logger = Logger.create('FolderMirror/removeMirroredFolder');

// Created automatically by the operating system
const systemFileNames = ['.DS_Store', 'Thumbs.db', 'desktop.ini'];

// Should be called after removing the folder's mirrored contents. The folder is kept if it contains anything else, since
// these files can't be restored from Joplin.
const removeMirroredFolder = async (folderPath: string) => {
	if (!await shim.fsDriver().exists(folderPath)) return;

	// Always remove the folder's ID. Otherwise, adding a file to the folder would restore the original notebook.
	await shim.fsDriver().remove(join(folderPath, folderInfoFileName));

	const remainingFiles = (await shim.fsDriver().readDirStats(folderPath)).filter(stat => !systemFileNames.includes(stat.path));
	if (remainingFiles.length) {
		logger.info(`Not removing ${folderPath}: It contains ${remainingFiles.length} item(s) that aren't mirrored.`);
	} else {
		await shim.fsDriver().remove(folderPath);
	}
};

export default removeMirroredFolder;
