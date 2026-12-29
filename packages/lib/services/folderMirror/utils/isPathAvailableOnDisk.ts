import { join } from 'path';
import shim from '../../../shim';
import { PathCheckEvent } from '../ItemTree';
import { isFolderItem } from '../types';
import existsWithSameCase from './existsWithSameCase';
import { folderInfoFileName } from './folderInfo';

// Prevents replacing files that aren't in the mirror (e.g. because the watcher hasn't reported them yet).
const isPathAvailableOnDisk = async (baseFilePath: string, { path, item, currentPath }: PathCheckEvent) => {
	const fullPath = join(baseFilePath, path);
	const stat = await shim.fsDriver().stat(fullPath);
	if (!stat) return true;

	const sameCase = await existsWithSameCase(baseFilePath, path);
	if (currentPath) {
		const foundItself = !sameCase && path.toLowerCase() === currentPath.toLowerCase();
		return foundItself;
	}

	// New notebooks can use an existing folder (e.g. when restored from the trash), unless it belongs to another notebook.
	return sameCase && isFolderItem(item) && stat.isDirectory() && !await shim.fsDriver().exists(join(fullPath, folderInfoFileName));
};

export default isPathAvailableOnDisk;
