import { extname } from 'path';
import Setting from '../../../models/Setting';
import hasSafeFileExtension from '../../../utils/hasSafeFileExtension';

// Security: Attachments can come from other users. Unlike Joplin, other applications might run a file (e.g. a .exe) without
// asking first. Adding ".bin" to the names of these files prevents this.
const needsBinExtension = (filename: string) => {
	const hasExtension = filename.includes('.');
	if (!hasExtension || filename.toLowerCase().endsWith('.bin') || hasSafeFileExtension(filename)) return false;

	const extensionsAllowedByUser: string[] = Setting.value('linking.extraAllowedExtensions');
	return !extensionsAllowedByUser.includes(extname(filename));
};

export default needsBinExtension;
