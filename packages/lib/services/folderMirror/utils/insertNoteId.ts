import { NoteEntity } from '../../database/types';
import { normalizeLineEndings, stripBom } from '../../../string-utils';
import { noteToFrontMatter, parse as parseFrontMatter } from '../../../utils/frontMatter';

const parseNoteFile = (fileContent: string) => parseFrontMatter(normalizeLineEndings(stripBom(fileContent))).metadata;

// Adds the note's ID to the content of its file. Unlike writing the full note, this preserves unsupported front matter
// (e.g. tags) and changes made to the file since it was last loaded. Returns null if the ID can't be added safely.
const insertNoteId = (fileContent: string, note: NoteEntity) => {
	const newLine = fileContent.includes('\r\n') ? '\r\n' : '\n';
	const body = stripBom(fileContent);
	const bom = fileContent.substring(0, fileContent.length - body.length);

	try {
		const original = parseNoteFile(fileContent);
		// If a file has an ID, but no title, the note's title is empty (see statToItem).
		const title = original.title || note.title;
		const newFields = noteToFrontMatter({ id: note.id, title: original.title ? '' : title }, [], { includeId: true, replaceResourceLinks: false })
			.replace(/\n/g, newLine);

		// Inserting at the start works regardless of which other properties are present.
		const frontMatterStart = body.match(/^---.*\r?\n/);
		const result = frontMatterStart
			? `${bom}${frontMatterStart[0]}${newFields}${body.substring(frontMatterStart[0].length)}`
			: `${bom}---${newLine}${newFields}---${newLine}${newLine}${body}`;

		// Parsing fails if the front matter already has a different "id" property, which could be used by another application.
		const updated = parseNoteFile(result);
		const isValid = updated.id === note.id && updated.title === title && updated.body === original.body;
		return isValid ? result : null;
	} catch (error) {
		return null;
	}
};

export default insertNoteId;
