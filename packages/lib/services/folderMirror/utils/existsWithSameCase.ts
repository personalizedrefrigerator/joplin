import { basename, dirname, join } from 'path';
import shim from '../../../shim';

// On file systems that aren't case-sensitive, fsDriver.exists('a.md') is also true for a file named A.md.
const existsWithSameCase = async (baseFilePath: string, path: string): Promise<boolean> => {
	if (path === '.') return true;
	if (!await shim.fsDriver().exists(join(baseFilePath, path))) return false;

	const parentPath = dirname(path);
	const siblings = await shim.fsDriver().readDirStats(join(baseFilePath, parentPath));
	return siblings.some(sibling => sibling.path === basename(path)) && await existsWithSameCase(baseFilePath, parentPath);
};

export default existsWithSameCase;
