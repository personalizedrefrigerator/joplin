import { normalizeLineEndings } from '../../../string-utils';
import { NoteEntity } from '../../database/types';

// Both trees use LF line endings. Otherwise, notes that use CRLF would never match their mirrored files.
const withNormalizedBody = (note: NoteEntity): NoteEntity => {
	return { ...note, body: normalizeLineEndings(note.body ?? '') };
};

export default withNormalizedBody;
