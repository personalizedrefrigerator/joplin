import Folder from '../../models/Folder';
import Note from '../../models/Note';
import { createFolderTree, createNoteAndResource, createTempDir, setupDatabaseAndSynchronizer, supportDir, switchClient } from '../../testing/test-utils';
import FolderMirror from './FolderMirror';
import { extname } from 'path';
import { join } from 'path/posix';
import createFilesFromPathRecord from '../../utils/pathRecord/createFilesFromPathRecord';
import verifyDirectoryMatches from '../../utils/pathRecord/verifyDirectoryMatches';
import directoryToPathRecord from '../../utils/pathRecord/directoryToPathRecord';
import * as fs from 'fs-extra';
import shim from '../../shim';
import Resource from '../../models/Resource';
import Setting from '../../models/Setting';
import ResourceService from '../ResourceService';
const { ALL_NOTES_FILTER_ID } = require('../../reserved-ids.js');

describe('FolderMirror.fullSync', () => {

	beforeEach(async () => {
		await setupDatabaseAndSynchronizer(1);
		await switchClient(1);

		// Required for AsyncActionQueue
		jest.useRealTimers();
	});

	it('should create notes in a local dir', async ()=> {
		const baseFolder = await Folder.save({ title: 'Base folder' });
		const folder1 = await Folder.save({ title: 'folder1', parent_id: baseFolder.id });
		const folder2 = await Folder.save({ title: 'folder2', parent_id: baseFolder.id });
		const folder3 = await Folder.save({ title: 'folder3', parent_id: folder2.id });
		const note1 = await Note.save({ title: 'note1', parent_id: folder1.id, body: 'Test' });
		const note2 = await Note.save({ title: 'note2', parent_id: folder1.id, body: '# Heading' });
		const note3 = await Note.save({ title: 'note3', parent_id: folder3.id, is_todo: 1 });
		const note3Copy = await Note.save({ title: 'note3', parent_id: folder3.id });

		const tempDir = await createTempDir();
		const mirror = new FolderMirror(tempDir, baseFolder.id);

		await mirror.fullSync();

		await verifyDirectoryMatches(tempDir, {
			[join(folder1.title, `${note1.title}.md`)]: [
				'---',
				'title: note1',
				`id: ${note1.id}`,
				'---',
				'',
				'Test',
			].join('\n'),
			[join(folder1.title, `${note2.title}.md`)]: [
				'---',
				'title: note2',
				`id: ${note2.id}`,
				'---',
				'',
				'# Heading',
			].join('\n'),
			[join(folder1.title, '.folder.yml')]: [
				`title: ${folder1.title}`,
				`id: ${folder1.id}`,
				'',
			].join('\n'),
			[join(folder2.title, folder3.title, `${note3.title}.md`)]: [
				'---',
				'title: note3',
				`id: ${note3.id}`,
				'completed?: no',
				'---',
				'',
				'',
			].join('\n'),
			[join(folder2.title, folder3.title, `${note3Copy.title}--1.md`)]: [
				'---',
				'title: note3',
				`id: ${note3Copy.id}`,
				'---',
				'',
				'',
			].join('\n'),
			[join(folder2.title, '.folder.yml')]: [
				`title: ${folder2.title}`,
				`id: ${folder2.id}`,
				'',
			].join('\n'),
			[join(folder2.title, folder3.title, '.folder.yml')]: [
				`title: ${folder3.title}`,
				`id: ${folder3.id}`,
				'',
			].join('\n'),
		});
	});

	it('should import notes from a local dir', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'test/a.md': '---\ntitle: A test\n---',
			'test/b.md': '---\ntitle: Another test\n---\nFoo',
			'test/foo/b.md': '---\ntitle: Another test (subfolder)\n---',
		});

		const baseFolder = await Folder.save({ title: 'base' });
		const mirror = new FolderMirror(tempDir, baseFolder.id);
		await mirror.fullSync();

		const innerFolder = await Folder.loadByTitle('test');

		expect(innerFolder).toMatchObject({ title: 'test' });
		const noteA = await Note.loadByTitle('A test');
		expect(noteA).toMatchObject({
			is_todo: 0,
			title: 'A test',
			parent_id: innerFolder.id,
			body: '',
		});
		const noteB = await Note.loadByTitle('Another test');
		expect(noteB).toMatchObject({
			is_todo: 0,
			title: 'Another test',
			parent_id: innerFolder.id,
			body: 'Foo',
		});

		const subFolder = await Folder.loadByTitle('foo');

		const noteB2 = await Note.loadByTitle('Another test (subfolder)');
		expect(noteB2).toMatchObject({
			is_todo: 0,
			title: 'Another test (subfolder)',
			parent_id: subFolder.id,
			body: '',
		});

		await verifyDirectoryMatches(tempDir, {
			'test/a.md': `---\ntitle: A test\nid: ${noteA.id}\n---\n\n`,
			'test/b.md': `---\ntitle: Another test\nid: ${noteB.id}\n---\n\nFoo`,
			'test/foo/b.md': `---\ntitle: Another test (subfolder)\nid: ${noteB2.id}\n---\n\n`,
			'test/.folder.yml': `title: ${innerFolder.title}\nid: ${innerFolder.id}\n`,
			'test/foo/.folder.yml': `title: ${subFolder.title}\nid: ${subFolder.id}\n`,
		});
	});

	it('should handle the case where a note has no or empty frontmatter', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'testFolder/a note.md': 'This is a test note with no frontmatter.',
			'testFolder/empty frontmatter.md': '---\n---\nTest.',
		});

		const mirror = new FolderMirror(tempDir, ALL_NOTES_FILTER_ID);
		await mirror.fullSync();

		const parentFolder = await Folder.loadByTitle('testFolder');
		const note = await Note.loadByTitle('a note');
		expect(note).toMatchObject({
			title: 'a note',
			body: 'This is a test note with no frontmatter.',
			parent_id: parentFolder.id,
		});

		const note2 = await Note.loadByTitle('empty frontmatter');
		expect(note2).toMatchObject({
			title: 'empty frontmatter',
			body: 'Test.',
			parent_id: parentFolder.id,
		});

		await verifyDirectoryMatches(tempDir, {
			'testFolder/a note.md': `---\ntitle: a note\nid: ${note.id}\n---\n\nThis is a test note with no frontmatter.`,
			'testFolder/empty frontmatter.md': `---\ntitle: empty frontmatter\nid: ${note2.id}\n---\n\nTest.`,
			'testFolder/.folder.yml': `title: testFolder\nid: ${parentFolder.id}\n`,
		});
	});

	it('should apply changes made to a local dir to notes', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'test/test_note.md': '---\ntitle: test_note\n---',
			'test/a.md': '---\ntitle: A test\n---',
			'test/b.md': '---\ntitle: Another test\n---\nFoo',
		});

		const mirror = new FolderMirror(tempDir, ALL_NOTES_FILTER_ID);
		await mirror.fullSync();

		await fs.appendFile(join(tempDir, 'test/test_note.md'), 'Testing 123...');
		await fs.appendFile(join(tempDir, 'test/a.md'), 'Testing...');

		await mirror.fullSync();

		const folder = await Folder.loadByTitle('test');

		const testNote = await Note.loadByTitle('test_note');
		expect(testNote).toMatchObject({
			title: 'test_note',
			body: 'Testing 123...',
			parent_id: folder.id,
		});

		const noteA = await Note.loadByTitle('A test');
		expect(noteA).toMatchObject({
			title: 'A test',
			body: 'Testing...',
			parent_id: folder.id,
		});

		const noteB = await Note.loadByTitle('Another test');
		expect(noteB).toMatchObject({
			title: 'Another test',
			body: 'Foo',
			parent_id: folder.id,
		});
		const expectedDirectoryContent = {
			'test/test_note.md': `---\ntitle: test_note\nid: ${testNote.id}\n---\n\nTesting 123...`,
			'test/a.md': `---\ntitle: A test\nid: ${noteA.id}\n---\n\nTesting...`,
			'test/b.md': `---\ntitle: Another test\nid: ${noteB.id}\n---\n\nFoo`,
			'test/.folder.yml': `title: test\nid: ${folder.id}\n`,
		};
		await verifyDirectoryMatches(tempDir, expectedDirectoryContent);

		// Should not change directory unnecessarily
		await mirror.fullSync();
		await verifyDirectoryMatches(tempDir, expectedDirectoryContent);
	});

	it.each([
		[{ 'test/foo.md': 'This is a test' }, 1],
		[{ 'test/foo.md': '---\ntitle: Foo---\n\n', 'test/bar.md': '---\ntitle: bar\n---\n\n' }, 2],
	])('should delete notes in dir when deleted in DB (case %#)', async (testData, expectedNoteCount) => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, testData);

		const baseFolderId = (await Folder.save({ title: 'base folder' })).id;
		const mirror = new FolderMirror(tempDir, baseFolderId);
		await mirror.fullSync();

		const noteIds = await Note.allIds();
		expect(noteIds).toHaveLength(expectedNoteCount);

		for (const id of noteIds) {
			await Note.delete(id, { toTrash: true });
			expectedNoteCount --;
			await mirror.fullSync();

			const dirStats = await shim.fsDriver().readDirStats(tempDir, { recursive: true });
			const markdownFiles = dirStats.map(stat => stat.path).filter(path => extname(path) === '.md');

			expect(markdownFiles.length).toBe(expectedNoteCount);
		}
	});

	it('should move notes in dir when moved in DB', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'a note.md': 'Note 1',
			'another note.md': 'Note 2',
			'newFolder/test.md': 'Note 3',
		});

		const mirror = new FolderMirror(tempDir, ALL_NOTES_FILTER_ID);
		await mirror.fullSync();

		const note1 = await Note.loadByTitle('a note');
		expect(note1.body).toBe('Note 1');
		const note2 = await Note.loadByTitle('another note');
		expect(note2.body).toBe('Note 2');
		const note3 = await Note.loadByTitle('test');
		expect(note3.body).toBe('Note 3');

		const targetFolder = await Folder.loadByTitle('newFolder');
		await Note.moveToFolder(note1.id, targetFolder.id);

		await mirror.fullSync();

		await verifyDirectoryMatches(tempDir, {
			'another note.md': `---\ntitle: another note\nid: ${note2.id}\n---\n\nNote 2`,
			'newFolder/test.md': `---\ntitle: test\nid: ${note3.id}\n---\n\nNote 3`,
			'newFolder/a note.md': `---\ntitle: a note\nid: ${note1.id}\n---\n\nNote 1`,
			'newFolder/.folder.yml': `title: newFolder\nid: ${targetFolder.id}\n`,
		});
	});

	it('should remove notes from dir when moved out of synced folder in DB', async () => {
		const syncFolder = await createFolderTree('', [
			{
				title: 'folder 1',
				children: [
					{
						title: 'note 1',
						body: 'Note 1',
					},
					{
						title: 'note 2',
					},
				],
			},
		]);

		const unsyncedFolderId = (await Folder.save({ title: 'Unsynced' })).id;
		const note1Id = (await Note.loadByTitle('note 1')).id;
		const note2Id = (await Note.loadByTitle('note 2')).id;

		const tempDir = await createTempDir();
		const mirror = new FolderMirror(tempDir, syncFolder.id);
		await mirror.fullSync();

		await verifyDirectoryMatches(tempDir, {
			'note 1.md': `---\ntitle: note 1\nid: ${note1Id}\n---\n\nNote 1`,
			'note 2.md': `---\ntitle: note 2\nid: ${note2Id}\n---\n\n`,
		});

		await Note.moveToFolder(note1Id, unsyncedFolderId);

		await mirror.fullSync();

		await verifyDirectoryMatches(tempDir, {
			'note 2.md': `---\ntitle: note 2\nid: ${note2Id}\n---\n\n`,
		});

		// Note should still exist
		expect(await Note.load(note1Id)).toMatchObject({
			id: note1Id,
			parent_id: unsyncedFolderId,
			body: 'Note 1',
			deleted_time: 0,
		});
	});

	it('should rename folders in DB when renamed in dir', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'another note.md': 'Note 2',
			'newFolder/test.md': 'Note 3',
		});

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		const newFolderId = (await Folder.loadByTitle('newFolder')).id;

		expect(await fs.readFile(join(tempDir, 'newFolder', '.folder.yml'), 'utf8')).toBe(`title: newFolder\nid: ${newFolderId}\n`);

		await fs.writeFile(join(tempDir, 'newFolder', '.folder.yml'), `title: New title\nid: ${newFolderId}\n`);
		await mirror.fullSync();

		expect(await Folder.load(newFolderId)).toMatchObject({
			id: newFolderId,
			title: 'New title',
			deleted_time: 0, // Should not be deleted
		});
	});

	it('should rename folders in dir when renamed in DB', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'another note.md': 'Note 2',
			'newFolder/test.md': 'Note 3',
		});

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		const newFolderId = (await Folder.loadByTitle('newFolder')).id;
		await Folder.save({ id: newFolderId, title: 'New Title' });

		await mirror.fullSync();

		expect(await fs.readFile(join(tempDir, 'New Title', '.folder.yml'), 'utf8')).toBe(`title: New Title\nid: ${newFolderId}\n`);

		expect(await Folder.load(newFolderId)).toMatchObject({
			id: newFolderId,
			title: 'New Title',
		});
	});

	it('should add a note to the remote, even if a note at the same path (but different ID) already exists', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note.md': '---\ntitle: note\nid: 1234567890abcdef0123123456789012\n---\n\n',
		});

		await Note.save({ title: 'note', id: '000000000000abcf0123123456789012', parent_id: '' }, { isNew: true });

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		expect(await Note.load('1234567890abcdef0123123456789012')).toMatchObject({ title: 'note', parent_id: '' });
		expect(await Note.load('000000000000abcf0123123456789012')).toMatchObject({ title: 'note', parent_id: '' });

		await verifyDirectoryMatches(tempDir, {
			'note.md': '---\ntitle: note\nid: 1234567890abcdef0123123456789012\n---\n\n',
			'note--1.md': '---\ntitle: note\nid: 000000000000abcf0123123456789012\n---\n\n',
		});
	});

	test('should give notes new IDs when duplicated', async () => {
		const tempDir = await createTempDir();
		const noteId = (await Note.save({ title: 'note', parent_id: '' })).id;

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		await verifyDirectoryMatches(tempDir, {
			'note.md': `---\ntitle: note\nid: ${noteId}\n---\n\n`,
		});

		await fs.writeFile(join(tempDir, 'Same-id note.md'), `---\ntitle: Same-id note\nid: ${noteId}\n---\n\nTest`, 'utf-8');

		await mirror.fullSync();

		const noteCopy = await Note.loadByTitle('Same-id note');
		await verifyDirectoryMatches(tempDir, {
			'Same-id note.md': `---\ntitle: Same-id note\nid: ${noteCopy.id}\n---\n\nTest`,
			'note.md': `---\ntitle: note\nid: ${noteId}\n---\n\n`,
		});
		expect(noteCopy.id).not.toBe(noteId);
	});

	test('should convert note links to relative links', async () => {
		const tempDir = await createTempDir();
		const note1Id = (await Note.save({ title: 'note1', parent_id: '', body: 'Test' })).id;
		const note2Id = (await Note.save({ title: 'note2', parent_id: '', body: `[Test](:/${note1Id})` })).id;
		const note3Id = (await Note.save({ title: 'note2', parent_id: '', body: `[Test](:/${note1Id}),[Test](:/${note1Id})` })).id;
		const note4Id = (await Note.save({ title: 'note4', parent_id: '', body: `[Test](:/${note2Id})\n\n[Test link](:/${note3Id})` })).id;

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		const expectedDirectoryContent = {
			'note1.md': `---\ntitle: note1\nid: ${note1Id}\n---\n\nTest`,
			'note2.md': `---\ntitle: note2\nid: ${note2Id}\n---\n\n[Test](./note1.md)`,
			'note2--1.md': `---\ntitle: note2\nid: ${note3Id}\n---\n\n[Test](./note1.md),[Test](./note1.md)`,
			'note4.md': `---\ntitle: note4\nid: ${note4Id}\n---\n\n[Test](./note2.md)\n\n[Test link](./note2--1.md)`,
		};

		await verifyDirectoryMatches(tempDir, expectedDirectoryContent);
		await mirror.fullSync();
		await verifyDirectoryMatches(tempDir, expectedDirectoryContent);

		expect(await Note.load(note1Id)).toMatchObject({
			title: 'note1',
			body: 'Test',
		});
		expect(await Note.load(note2Id)).toMatchObject({
			title: 'note2',
			body: `[Test](:/${note1Id})`,
		});
		expect(await Note.load(note3Id)).toMatchObject({
			title: 'note2',
			body: `[Test](:/${note1Id}),[Test](:/${note1Id})`,
		});
	});

	test('should convert relative links to note links', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note.md': '---\ntitle: note\n---\n\n# Test\n\n[other note](./foo/a.md)',
			'note2.md': '---\ntitle: note2\n---\n\n# Test\n\n[Another note](./foo/a.md), and [another](./note.md)',
			'foo/a.md': '---\ntitle: NoteA\n---\n\n[first](../note.md)',
			'foo/b.md': '---\ntitle: b\n---\n\n[first](./a.md)',
		});

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		const folder = await Folder.loadByTitle('foo');
		expect(folder.parent_id).toBe('');

		const note = await Note.loadByTitle('note');
		const note2 = await Note.loadByTitle('note2');
		const noteA = await Note.loadByTitle('NoteA');
		const noteB = await Note.loadByTitle('b');

		expect(note).toMatchObject({
			parent_id: '',
			body: `# Test\n\n[other note](:/${noteA.id})`,
		});
		expect(note2).toMatchObject({
			parent_id: '',
			body: `# Test\n\n[Another note](:/${noteA.id}), and [another](:/${note.id})`,
		});

		const expectedDirectoryContent = {
			'note.md': `---\ntitle: note\nid: ${note.id}\n---\n\n# Test\n\n[other note](./foo/a.md)`,
			'note2.md': `---\ntitle: note2\nid: ${note2.id}\n---\n\n# Test\n\n[Another note](./foo/a.md), and [another](./note.md)`,
			'foo/b.md': `---\ntitle: b\nid: ${noteB.id}\n---\n\n[first](./a.md)`,
			'foo/a.md': `---\ntitle: NoteA\nid: ${noteA.id}\n---\n\n[first](../note.md)`,
			'foo/.folder.yml': `title: foo\nid: ${folder.id}\n`,
		};
		await verifyDirectoryMatches(tempDir, expectedDirectoryContent);
		await mirror.fullSync();
		await verifyDirectoryMatches(tempDir, expectedDirectoryContent);
	});

	test('relative links should stay consistent with folder naming when folders are renamed', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note.md': '---\ntitle: note\n---\n\n# Test\n\n[other note](./foo/a.md)',
			'note2.md': '---\ntitle: note2\n---\n\n# Test\n\n[Another note](./foo/a.md), and [another](./note.md)',
			'foo/a.md': '---\ntitle: NoteA\n---\n\n[first](../note.md)',
			'foo/b.md': '---\ntitle: b\n---\n\n[first](./a.md)',
			'foo/.folder.yml': 'title: renamed\nid: aad95b08c3784853ba356db1c0a8f327',
		});

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		const folder = await Folder.loadByTitle('renamed');
		expect(folder.parent_id).toBe('');

		const note = await Note.loadByTitle('note');
		const note2 = await Note.loadByTitle('note2');
		const noteA = await Note.loadByTitle('NoteA');
		const noteB = await Note.loadByTitle('b');

		expect(note).toMatchObject({
			parent_id: '',
			body: `# Test\n\n[other note](:/${noteA.id})`,
		});
		expect(note2).toMatchObject({
			parent_id: '',
			body: `# Test\n\n[Another note](:/${noteA.id}), and [another](:/${note.id})`,
		});

		await verifyDirectoryMatches(tempDir, {
			'note.md': `---\ntitle: note\nid: ${note.id}\n---\n\n# Test\n\n[other note](./foo/a.md)`,
			'note2.md': `---\ntitle: note2\nid: ${note2.id}\n---\n\n# Test\n\n[Another note](./foo/a.md), and [another](./note.md)`,
			'foo/b.md': `---\ntitle: b\nid: ${noteB.id}\n---\n\n[first](./a.md)`,
			'foo/a.md': `---\ntitle: NoteA\nid: ${noteA.id}\n---\n\n[first](../note.md)`,
			'foo/.folder.yml': `title: renamed\nid: ${folder.id}\n`,
		});
	});

	test('should ignore invalid IDs', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note.md': '---\ntitle: note\nid: notAnId\n---\n\nTest',
			'folder/.folder.yml': 'title: folder\nid: another-bad-id',
			'resources/test.txt': 'Test',
			'resources/test.txt.metadata.yml': 'title: test\nid: ../../test',
		});

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		const note = await Note.loadByTitle('note');
		expect(note.id).not.toBe('notAnId');
		expect(note.id).toMatch(/^[a-z0-9]{32}$/);

		const folder = await Folder.loadByTitle('folder');
		expect(folder.id).toMatch(/^[a-z0-9]{32}$/);

		const resource = await Resource.loadByTitle('test');
		expect(resource.id).toMatch(/^[a-z0-9]{32}$/);

		await verifyDirectoryMatches(tempDir, {
			'note.md': `---\ntitle: note\nid: ${note.id}\n---\n\nTest`,
			'folder/.folder.yml': `title: folder\nid: ${folder.id}\n`,
			'resources/test.txt': 'Test',
			'resources/test.txt.metadata.yml': `title: test\nid: ${resource.id}\n`,
		});
	});

	test('should store Joplin resources in a resources/ directory', async () => {
		const tempDir = await createTempDir();

		const { note, resource } = await createNoteAndResource({ noteTitle: 'note' });

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		const checkDirectoryContent = async () => {
			expect(await fs.readFile(join(tempDir, 'note.md'), 'utf8')).toBe(`---\ntitle: note\nid: ${note.id}\n---\n\n![photo.jpg](./resources/photo.jpg)`);
			expect(await fs.readFile(join(tempDir, 'resources', 'photo.jpg.metadata.yml'), 'utf8')).toBe(`title: ${resource.title}\nid: ${resource.id}\n`);
			expect(
				await shim.fsDriver().md5File(join(tempDir, 'resources', 'photo.jpg')),
			).toBe(
				await shim.fsDriver().md5File(Resource.fullPath(resource)),
			);
		};

		await checkDirectoryContent();

		// Another full sync shouldn't change the output content.
		await mirror.fullSync();
		await checkDirectoryContent();
	});

	test('should correctly title resources with the same name', async () => {
		const tempDir = await createTempDir();

		const mirror = new FolderMirror(tempDir, '');

		let note = await Note.save({ title: 'test', parent_id: '', body: 'Test' });

		for (let i = 0; i < 3; i++) {
			note = await shim.attachFileToNote(note, `${supportDir}/sample.txt`, { position: note.body.length });
		}

		await mirror.fullSync();

		const expected = {
			'resources/sample.txt': 'just testing',
			'resources/sample.txt.metadata.yml': /.*/,
			'resources/sample--1.txt': 'just testing',
			'resources/sample--1.txt.metadata.yml': /.*/,
			'resources/sample--2.txt': 'just testing',
			'resources/sample--2.txt.metadata.yml': /.*/,
			'test.md': `---\ntitle: test\nid: ${note.id}\n---\n\nTest[sample.txt](./resources/sample.txt)[sample.txt](./resources/sample--1.txt)[sample.txt](./resources/sample--2.txt)`,
		};

		await verifyDirectoryMatches(tempDir, expected);

		// A resync shouldn't change anything.
		await mirror.fullSync();
		await verifyDirectoryMatches(tempDir, expected);

		const updatedNote = await Note.loadByTitle('test');
		expect(updatedNote).toMatchObject({
			id: note.id,
			title: 'test',
		});
		expect(updatedNote.body).toMatch(/^Test\[sample\.txt\]\(:\/.{32}\)\[sample\.txt\]\(:\/.{32}\)\[sample\.txt\]\(:\/.{32}\)/);
	});

	test('should not fail if a child of a local folder has been deleted', async () => {
		const tempDir = await createTempDir();

		const folder1 = await Folder.save({ title: 'test', parent_id: '' });
		await Folder.save({ title: 'deleted', parent_id: folder1.id, deleted_time: Date.now() });

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		await verifyDirectoryMatches(tempDir, {
			'test/.folder.yml': `title: test\nid: ${folder1.id}\n`,
		});
	});

	test('should change a task\'s completed field when changed in a file', async () => {
		const tempDir = await createTempDir();
		const task = await Note.save({ is_todo: 1, todo_completed: 0, title: 'Task', body: 'test', parent_id: '' });

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		await verifyDirectoryMatches(tempDir, {
			'Task.md': `---\ntitle: Task\nid: ${task.id}\ncompleted?: no\n---\n\ntest`,
		});

		await fs.writeFile(join(tempDir, 'Task.md'), `---\ntitle: Task\nid: ${task.id}\ncompleted?: yes\n---\n\ntest`);
		await mirror.fullSync();

		const updatedTask = await Note.load(task.id);
		expect(updatedTask).toMatchObject({
			is_todo: 1,
			body: 'test',
			parent_id: '',
		});
		expect(updatedTask.todo_completed).toBeGreaterThan(0);
		await verifyDirectoryMatches(tempDir, {
			'Task.md': `---\ntitle: Task\nid: ${task.id}\ncompleted?: yes\n---\n\ntest`,
		});
	});

	// it('should delete notes locally when deleted remotely', async () => {
	// 	;
	// });

	// it('should create folders locally when created remotely', async () => {
	// 	;
	// });

	// it('should remove folders locally when removed remotely', async () => {
	// 	;
	// });

	test('should not save unchanged items', async () => {
		const folder = await Folder.save({ title: 'folder', parent_id: '' });
		const target = await Note.save({ title: 'target', body: '', parent_id: folder.id });
		const source = await Note.save({
			title: 'source', body: `[link](:/${target.id})`, parent_id: folder.id, is_todo: 1, todo_completed: 1234567,
		});
		const loadItems = async () => [await Folder.load(folder.id), await Note.load(target.id), await Note.load(source.id)];
		const originalItems = await loadItems();

		const mirror = new FolderMirror(await createTempDir(), '');
		// The first sync writes the items to files. The second compares them.
		await mirror.fullSync();
		await mirror.fullSync();

		expect(await loadItems()).toEqual(originalItems);
	});

	test('should convert path links in the database when the link target exists', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, { 'a.md': 'Test' });
		const source = await Note.save({ title: 'b', body: '[link](./a.md)', parent_id: '' });

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();
		await mirror.fullSync();

		const target = await Note.loadByTitle('a');
		expect((await Note.load(source.id)).body).toBe(`[link](:/${target.id})`);
	});

	test('should not add notes from disk to an unrelated folder with the same title as their folder', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, { 'work/onDisk.md': 'Test' });
		const existingFolder = await Folder.save({ title: 'work', parent_id: '' });

		const mirror = new FolderMirror(tempDir, '');
		await mirror.fullSync();

		const note = await Note.loadByTitle('onDisk');
		expect(note.parent_id).not.toBe(existingFolder.id);
		expect(await Folder.load(note.parent_id)).toMatchObject({ title: 'work' });
	});

	// TODO: test notes with duplicate names
	// TODO: test folder with duplicate names


	test.each([
		{ label: 'newer', timeOffset: 60_000 },
		{ label: 'older', timeOffset: -60_000 },
	])('should not move folders with the same title when their paths on disk are swapped and $label', async ({ timeOffset }) => {
		const folders = [
			await Folder.save({ title: 'folder', parent_id: '' }),
			await Folder.save({ title: 'folder', parent_id: '' }),
		];
		const notes = [
			await Note.save({ title: 'note 0', body: '', parent_id: folders[0].id }),
			await Note.save({ title: 'note 1', body: '', parent_id: folders[1].id }),
		];

		const tempDir = await createTempDir();
		await new FolderMirror(tempDir, '').fullSync();

		await fs.move(join(tempDir, 'folder'), join(tempDir, 'original'));
		await fs.move(join(tempDir, 'folder--1'), join(tempDir, 'folder'));
		await fs.move(join(tempDir, 'original'), join(tempDir, 'folder--1'));
		const updatedTime = new Date(Date.now() + timeOffset);
		for (const path of ['folder', 'folder/.folder.yml', 'folder--1', 'folder--1/.folder.yml']) {
			await fs.utimes(join(tempDir, path), updatedTime, updatedTime);
		}
		const filesBefore = await directoryToPathRecord(tempDir);
		const newNote = await Note.save({ title: 'new', body: '', parent_id: folders[1].id });

		await new FolderMirror(tempDir, '').fullSync();

		await verifyDirectoryMatches(tempDir, {
			...filesBefore,
			'folder/new.md': `---\ntitle: new\nid: ${newNote.id}\n---\n\n`,
		});
		for (const [index, folder] of folders.entries()) {
			expect(await Folder.load(folder.id)).toMatchObject({ title: 'folder', parent_id: '' });
			expect(await Note.load(notes[index].id)).toMatchObject({ parent_id: folder.id });
		}
	});

	test('should ignore hidden files and folders', async () => {
		const hiddenFiles = {
			'.git/config': 'Not mirrored',
			'.git/note.md': 'Not mirrored',
			'folder/.hidden.md': 'Not mirrored',
			'folder/.hidden/subfolder/note.md': 'Not mirrored',
			'resources/.DS_Store': 'Not mirrored',
		};
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, { ...hiddenFiles, 'folder/note.md': 'Mirrored' });

		await new FolderMirror(tempDir, '').fullSync();

		expect(await Folder.all()).toMatchObject([{ title: 'folder' }]);
		expect(await Note.all()).toMatchObject([{ title: 'note', body: 'Mirrored' }]);
		expect(await Resource.all()).toEqual([]);
		const files = await directoryToPathRecord(tempDir);
		expect(files).toMatchObject(hiddenFiles);
		expect(Object.keys(files).sort()).toEqual([...Object.keys(hiddenFiles), 'folder/.folder.yml', 'folder/note.md'].sort());
	});

	test.each([
		{ title: '.a', expectedName: '%2ea' },
		{ title: '..', expectedName: '%2e.' },
		{ title: '', expectedName: 'Untitled' },
	])('should not create hidden files for items with the title "$title"', async ({ title, expectedName }) => {
		const folder = await Folder.save({ title, parent_id: '' });
		const note = await Note.save({ title, body: 'Test', parent_id: folder.id });

		const tempDir = await createTempDir();
		for (let i = 0; i < 3; i++) {
			await new FolderMirror(tempDir, '').fullSync();

			expect(Object.keys(await directoryToPathRecord(tempDir)).sort()).toEqual([
				`${expectedName}/.folder.yml`,
				`${expectedName}/${expectedName}.md`,
			].sort());
			expect(await Folder.load(folder.id)).toMatchObject({ title });
			expect(await Note.load(note.id)).toMatchObject({ title, body: 'Test', parent_id: folder.id });
		}
	});

	test.each([
		{ filename: 'Makefile', expectedName: 'Makefile', mime: 'application/octet-stream' },
		// Joplin can know a file's type, even if it can't be determined from the filename.
		{ filename: 'test.unknown', expectedName: 'test.unknown.bin', mime: 'application/x-test' },
	])('should not change the type of resources with an unknown file extension ($filename)', async ({ filename, expectedName, mime }) => {
		const sourcePath = join(await createTempDir(), filename);
		await fs.writeFile(sourcePath, 'Test');
		const resource = await shim.createResourceFromPath(sourcePath);
		await Resource.save({ id: resource.id, mime });
		await Note.save({ title: 'note', body: `[link](:/${resource.id})`, parent_id: '' });

		const tempDir = await createTempDir();
		for (let i = 0; i < 2; i++) {
			await new FolderMirror(tempDir, '').fullSync();

			expect(await fs.readFile(join(tempDir, 'resources', expectedName), 'utf8')).toBe('Test');
			const updatedResource = await Resource.load(resource.id);
			expect(updatedResource).toMatchObject({ title: filename, mime });
			expect(await fs.readFile(Resource.fullPath(updatedResource), 'utf8')).toBe('Test');
		}
	});

	test.each(['Makefile', 'test.unknown'])('should add resources with an unknown file extension to Joplin (%s)', async (filename) => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, { [`resources/${filename}`]: 'Test' });

		await new FolderMirror(tempDir, '').fullSync();

		const resources = await Resource.all();
		expect(resources).toMatchObject([{ mime: 'application/octet-stream' }]);
		expect(await fs.readFile(Resource.fullPath(resources[0]), 'utf8')).toBe('Test');
	});

	test.each([
		{ filename: '../../a.txt', expectedName: '%2e.%2f..%2fa.txt' },
		{ filename: 'a/../../../a.txt', expectedName: 'a%2f..%2f..%2f..%2fa.txt' },
		{ filename: 'a\\..\\..\\..\\a.txt', expectedName: 'a%5c..%5c..%5c..%5ca.txt' },
		{ filename: '/a.txt', expectedName: '%2fa.txt' },
		{ filename: '..', expectedName: '%2e..txt' },
	])('should not write resources outside of the resources folder (filename: $filename)', async ({ filename, expectedName }) => {
		const sourcePath = join(await createTempDir(), 'a.txt');
		await fs.writeFile(sourcePath, 'Test');
		const resource = await shim.createResourceFromPath(sourcePath);
		// The filename can come from another user (e.g. through a shared folder)
		await Resource.save({ id: resource.id, filename });
		await Note.save({ title: 'note', body: `[link](:/${resource.id})`, parent_id: '' });

		const parentDir = await createTempDir();
		const mirrorDir = join(parentDir, 'parent', 'mirror');
		await fs.mkdirp(mirrorDir);
		for (let i = 0; i < 3; i++) {
			await new FolderMirror(mirrorDir, '').fullSync();

			expect(Object.keys(await directoryToPathRecord(parentDir)).sort()).toEqual([
				'parent/mirror/note.md',
				`parent/mirror/resources/${expectedName}`,
				`parent/mirror/resources/${expectedName}.metadata.yml`,
			]);
			expect(await fs.readFile(Resource.fullPath(await Resource.load(resource.id)), 'utf8')).toBe('Test');
		}
	});

	test.each([
		{ filename: 'setup.exe', expectedName: 'setup.exe.bin' },
		{ filename: 'setup.EXE', expectedName: 'setup.EXE.bin' },
		{ filename: 'report.pdf.exe', expectedName: 'report.pdf.exe.bin' },
		// Windows ignores trailing dots
		{ filename: 'setup.exe.', expectedName: 'setup.exe..bin' },
		{ filename: 'a.metadata.yml', expectedName: 'a.metadata.yml.bin' },
		{ filename: 'firmware.bin', expectedName: 'firmware.bin' },
		{ filename: 'setup.exe.bin', expectedName: 'setup.exe.bin' },
		{ filename: 'report.pdf', expectedName: 'report.pdf' },
	])('should add .bin to the names of potentially harmful resources from Joplin (filename: "$filename")', async ({ filename, expectedName }) => {
		const sourcePath = join(await createTempDir(), filename);
		await fs.writeFile(sourcePath, 'Test');
		const { id } = await shim.createResourceFromPath(sourcePath);
		await Resource.save({ id, filename });
		const originalResource = await Resource.load(id);
		await Note.save({ title: 'note', body: `[link](:/${id})`, parent_id: '' });

		const tempDir = await createTempDir();
		for (let i = 0; i < 3; i++) {
			await new FolderMirror(tempDir, '').fullSync();

			expect((await fs.readdir(join(tempDir, 'resources'))).sort()).toEqual([expectedName, `${expectedName}.metadata.yml`]);
			const resource = await Resource.load(id);
			expect(resource).toMatchObject({ filename, title: originalResource.title, file_extension: originalResource.file_extension });
			expect(await fs.readFile(Resource.fullPath(resource), 'utf8')).toBe('Test');
			expect(await Note.loadByTitle('note')).toMatchObject({ body: `[link](:/${id})` });
		}
	});

	test('should not add .bin to file types allowed by the user', async () => {
		const createResource = async (filename: string) => {
			const sourcePath = join(await createTempDir(), filename);
			await fs.writeFile(sourcePath, 'Test');
			const resource = await shim.createResourceFromPath(sourcePath);
			await Note.save({ title: 'note', body: `[link](:/${resource.id})`, parent_id: '' });
			return resource;
		};
		const resource1 = await createResource('before.exe');
		const tempDir = await createTempDir();
		await new FolderMirror(tempDir, '').fullSync();

		Setting.setValue('linking.extraAllowedExtensions', ['.exe']);
		const resource2 = await createResource('after.exe');

		for (let i = 0; i < 2; i++) {
			await new FolderMirror(tempDir, '').fullSync();

			const files = await fs.readdir(join(tempDir, 'resources'));
			expect(files.filter(name => !name.endsWith('.metadata.yml')).sort()).toEqual(['after.exe', 'before.exe.bin']);
			// Should still use the original extension in Joplin
			expect(await Resource.load(resource1.id)).toMatchObject({ file_extension: 'exe' });
			expect(await Resource.load(resource2.id)).toMatchObject({ file_extension: 'exe' });
		}
	});

	test('should only add .bin to a file from disk if its content is changed in Joplin', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'resources/tool.exe': 'From disk',
			'note.md': '[link](./resources/tool.exe)',
		});

		for (let i = 0; i < 3; i++) {
			await new FolderMirror(tempDir, '').fullSync();
			expect((await fs.readdir(join(tempDir, 'resources'))).sort()).toEqual(['tool.exe', 'tool.exe.metadata.yml']);

			// Changes to other properties are safe
			const [resource] = await Resource.all();
			await Resource.save({ id: resource.id, title: `Title ${i}` });
		}

		const [resource] = await Resource.all();
		await fs.writeFile(Resource.fullPath(resource), 'From Joplin');
		await Resource.save({ id: resource.id, blob_updated_time: Date.now() });

		for (let i = 0; i < 2; i++) {
			await new FolderMirror(tempDir, '').fullSync();

			const files = await directoryToPathRecord(tempDir);
			expect(Object.keys(files).sort()).toEqual(['note.md', 'resources/tool.exe.bin', 'resources/tool.exe.bin.metadata.yml']);
			expect(files['resources/tool.exe.bin']).toBe('From Joplin');
			expect(files['note.md']).toContain('[link](./resources/tool.exe.bin)');
			expect(await Resource.all()).toMatchObject([{ id: resource.id, file_extension: 'exe' }]);
		}
	});

	test.each([
		{ label: 'full location', location: 'latitude: 47.67399310\nlongitude: -122.12150910\naltitude: 0.0000\n' },
		{ label: 'latitude only', location: 'latitude: 47.67399310\n' },
	])('should support updating files that include a location ($label)', async ({ location }) => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note.md': `---\ntitle: note\n${location}---\n\nTest`,
		});

		// Writes the new note's ID to the file
		await new FolderMirror(tempDir, '').fullSync();

		const note = await Note.loadByTitle('note');
		expect(note).toMatchObject({ body: 'Test', latitude: '47.67399310' });
		expect(await directoryToPathRecord(tempDir)).toEqual({
			'note.md': `---\ntitle: note\nid: ${note.id}\n${location}---\n\nTest`,
		});
	});

	test('should not remove unused resources from disk', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, { 'resources/test.txt': 'Test' });

		for (let i = 0; i < 3; i++) {
			await new FolderMirror(tempDir, '').fullSync();

			const resources = await Resource.all();
			expect(resources).toHaveLength(1);
			expect(await directoryToPathRecord(tempDir)).toEqual({
				'resources/test.txt': 'Test',
				'resources/test.txt.metadata.yml': `title: test\nid: ${resources[0].id}\n`,
			});
		}
	});

	test('should remove resources from disk when only used by notes outside of the mirrored folder', async () => {
		const mirroredFolder = await Folder.save({ title: 'mirrored' });
		const otherFolder = await Folder.save({ title: 'other' });
		const sourcePath = join(await createTempDir(), 'test.txt');
		await fs.writeFile(sourcePath, 'Test');
		const { id } = await shim.createResourceFromPath(sourcePath);
		const note = await Note.save({ title: 'note', body: `[link](:/${id})`, parent_id: mirroredFolder.id });

		const tempDir = await createTempDir();
		await new FolderMirror(tempDir, mirroredFolder.id).fullSync();
		expect(await fs.readdir(join(tempDir, 'resources'))).toContain('test.txt');

		await Note.save({ id: note.id, parent_id: otherFolder.id });
		await ResourceService.instance().indexNoteResources();
		await new FolderMirror(tempDir, mirroredFolder.id).fullSync();

		expect(await fs.readdir(join(tempDir, 'resources'))).not.toContain('test.txt');
		expect(await fs.readFile(Resource.fullPath(await Resource.load(id)), 'utf8')).toBe('Test');
	});

	test('should not mix up the content of resources with the same name', async () => {
		const sourcePath = join(await createTempDir(), 'test.txt');
		await fs.writeFile(sourcePath, 'From Joplin');
		const joplinResource = await shim.createResourceFromPath(sourcePath);
		await Note.save({ title: 'joplin', body: `[link](:/${joplinResource.id})`, parent_id: '' });

		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'resources/test.txt': 'From disk',
			'disk.md': '[link](./resources/test.txt)',
		});

		for (let i = 0; i < 2; i++) {
			await new FolderMirror(tempDir, '').fullSync();

			const linkedContent = async (noteTitle: string) => {
				const { body } = await Note.loadByTitle(noteTitle);
				const [resourceId] = await Note.linkedResourceIds(body);
				return await fs.readFile(Resource.fullPath(await Resource.load(resourceId)), 'utf8');
			};
			expect(await linkedContent('joplin')).toBe('From Joplin');
			expect(await linkedContent('disk')).toBe('From disk');
			expect(await directoryToPathRecord(tempDir)).toMatchObject({
				'resources/test.txt': 'From disk',
				'resources/test--1.txt': 'From Joplin',
			});
		}
	});

	test('should convert links in a new folder when a notebook with the same title exists', async () => {
		const existingFolder = await Folder.save({ title: 'folder', parent_id: '' });
		await Note.save({ title: 'target', body: 'From Joplin', parent_id: existingFolder.id });

		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'folder/source.md': '[link](./target.md)',
			'folder/target.md': 'From disk',
		});
		await new FolderMirror(tempDir, '').fullSync();

		const target = (await Note.all()).find(note => note.body === 'From disk');
		expect(await Note.loadByTitle('source')).toMatchObject({
			body: `[link](:/${target.id})`,
			parent_id: target.parent_id,
		});
		expect(target.parent_id).not.toBe(existingFolder.id);
	});
});
