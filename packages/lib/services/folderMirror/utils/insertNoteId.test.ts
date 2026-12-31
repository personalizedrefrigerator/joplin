import insertNoteId from './insertNoteId';

const id = 'a393d2f435dc4eae8f4dc690055c7960';

describe('insertNoteId', () => {
	test.each([
		{
			label: 'no front matter',
			content: 'Test',
			expected: `---\ntitle: note\nid: ${id}\n---\n\nTest`,
		},
		{
			label: 'an empty file',
			content: '',
			expected: `---\ntitle: note\nid: ${id}\n---\n\n`,
		},
		{
			label: 'a body that starts with an empty line',
			content: '\nTest',
			expected: `---\ntitle: note\nid: ${id}\n---\n\n\nTest`,
		},
		{
			label: 'unsupported front matter',
			content: '---\ntitle: Title\ntags:\n  - a\ncustom: 1 # Comment\n---\n\nTest',
			expected: `---\nid: ${id}\ntitle: Title\ntags:\n  - a\ncustom: 1 # Comment\n---\n\nTest`,
		},
		{
			label: 'a property before a multi-line title',
			content: '---\ncustom: 1\ntitle: >-\n  Line 1\n  Line 2\n---\n\nTest',
			expected: `---\nid: ${id}\ncustom: 1\ntitle: >-\n  Line 1\n  Line 2\n---\n\nTest`,
		},
		{
			label: 'a multi-line title',
			content: '---\ntitle: >-\n  Line 1\n  Line 2\n---\n\nTest',
			expected: `---\nid: ${id}\ntitle: >-\n  Line 1\n  Line 2\n---\n\nTest`,
		},
		{
			label: 'front matter without a title',
			content: '---\ntags: [a]\n---\nTest',
			expected: `---\ntitle: note\nid: ${id}\ntags: [a]\n---\nTest`,
		},
		{
			label: 'a byte order mark and Windows line endings',
			content: '\uFEFF---\r\ntitle: Title\r\n---\r\n\r\nLine 1\r\nLine 2',
			expected: `\uFEFF---\r\nid: ${id}\r\ntitle: Title\r\n---\r\n\r\nLine 1\r\nLine 2`,
		},
	])('should only add the ID and, if missing, the title ($label)', ({ content, expected }) => {
		expect(insertNoteId(content, { id, title: 'note' })).toBe(expected);
	});

	test.each([
		{ label: 'an ID from another application', content: '---\ntitle: Title\nid: 20261230\n---\n\nTest' },
		{ label: 'invalid front matter', content: '---\n[\n---\n\nTest' },
	])('should return null if the ID cannot be added safely ($label)', ({ content }) => {
		expect(insertNoteId(content, { id, title: 'note' })).toBe(null);
	});
});
