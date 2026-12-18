import { readJson } from 'fs-extra';
import { dirname, join } from 'path';
import type { ClipboardSnapshot } from '../tools/takeClipboardSnapshot';

// Loads a snapshot created by takeClipboardSnapshot
const loadClipboardSnapshot = async (fileName: string): Promise<ClipboardSnapshot> => {
	return await readJson(join(dirname(__dirname), 'resources', 'clipboard-snapshots', fileName));
};

export default loadClipboardSnapshot;
