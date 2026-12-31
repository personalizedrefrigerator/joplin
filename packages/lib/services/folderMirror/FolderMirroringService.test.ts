import Note from '../../models/Note';
import { createTempDir, setupDatabaseAndSynchronizer, supportDir, switchClient } from '../../testing/test-utils';
import FolderMirroringService from './FolderMirroringService';
import { join } from 'path';
import * as fs from 'fs-extra';
import { Store, createStore } from 'redux';
import reducer, { State as AppState, defaultState } from '../../reducer';
import BaseItem from '../../models/BaseItem';
import Folder from '../../models/Folder';
import createFilesFromPathRecord from '../../utils/pathRecord/createFilesFromPathRecord';
import verifyDirectoryMatches from '../../utils/pathRecord/verifyDirectoryMatches';
import directoryToPathRecord from '../../utils/pathRecord/directoryToPathRecord';
import Resource from '../../models/Resource';
import shim from '../../shim';
import { mockDirectoryWatcher, mockNextSave, waitForNoteChange, waitForTestNoteToBeWritten } from './utils/test-utils';
import { DirectoryWatchEventType } from '../../fs-driver-base';

interface SampleItemIds {
	folderAId: string;
	folderBId: string;
	noteId: string;
}

const mirrorTestResource = async () => {
	const tempDir = await createTempDir();
	const sourcePath = join(await createTempDir(), 'resource.txt');
	await fs.writeFile(sourcePath, 'Original');
	const { id } = await shim.createResourceFromPath(sourcePath, { title: 'resource' });
	await Note.save({ title: 'Note', body: `[resource](:/${id})`, parent_id: '' });

	const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
	return { id, tempDir, mirror, resourcePath: join(tempDir, 'resources', 'resource.txt') };
};

let store: Store<AppState>;
describe('FolderMirroringService', () => {

	beforeEach(async () => {
		await setupDatabaseAndSynchronizer(1);
		await switchClient(1);

		const testReducer = (state = defaultState, action: unknown) => {
			return reducer(state, action);
		};
		store = createStore(testReducer);

		BaseItem.dispatch = store.dispatch;

		// Needed for AsyncActionQueue
		jest.useRealTimers();
	});
	afterEach(async () => {
		await FolderMirroringService.instance().reset();
	});

	test('waitForTestNoteToBeWritten should clean up the files it creates', async () => {
		const tempDir = await createTempDir();

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		// Directory should be empty
		await verifyDirectoryMatches(tempDir, {});
	});

	test('should return an existing folder mirror, if it exists', async () => {
		const tempDir = await createTempDir();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		expect(mirror).toBe(await FolderMirroringService.instance().mirrorFolder(tempDir, ''));

		const otherTempDir = await createTempDir();
		expect(mirror).not.toBe(await FolderMirroringService.instance().mirrorFolder(otherTempDir, ''));
	});

	test('should create notes and folders locally when created in an initially-empty, watched remote folder', async () => {
		const tempDir = await createTempDir();
		await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		let changeListener = waitForNoteChange();
		await fs.writeFile(join(tempDir, 'a.md'), 'This is a test...', 'utf8');
		await changeListener;

		expect((await Note.loadByTitle('a')).body).toBe('This is a test...');

		changeListener = waitForNoteChange();
		await fs.writeFile(join(tempDir, 'b.md'), '---\ntitle: Title\n---\n\nThis is another test...', 'utf8');
		await changeListener;

		expect((await Note.loadByTitle('Title')).body).toBe('This is another test...');

		changeListener = waitForNoteChange();
		// Create both a test folder and a test note -- creating a new folder doesn't trigger an item change
		// event.
		await fs.mkdir(join(tempDir, 'folder'));
		await fs.writeFile(join(tempDir, 'note.md'), 'A test note.', 'utf8');
		await changeListener;

		const subfolder = await Folder.loadByTitle('folder');
		expect(subfolder).toMatchObject({ title: 'folder' });

		changeListener = waitForNoteChange();
		await fs.writeFile(join(tempDir, 'folder', 'test_note.md'), 'A note in a folder', 'utf8');
		await changeListener;

		expect(await Note.loadByTitle('test_note')).toMatchObject({ body: 'A note in a folder', parent_id: subfolder.id });
	});

	test('should create folders remotely when created locally', async () => {
		const tempDir = await createTempDir();
		await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		const folder1 = await Folder.save({ title: 'test', parent_id: '' });
		const folder2 = await Folder.save({ title: 'test2', parent_id: folder1.id });
		const note = await Note.save({ title: 'note', parent_id: folder2.id, body: 'test' });

		await waitForTestNoteToBeWritten(tempDir);

		await verifyDirectoryMatches(tempDir, {
			'test/.folder.yml': `title: ${folder1.title}\nid: ${folder1.id}\n`,
			'test/test2/.folder.yml': `title: ${folder2.title}\nid: ${folder2.id}\n`,
			'test/test2/note.md': `---\ntitle: ${note.title}\nid: ${note.id}\n---\n\ntest`,
		});
	});

	test('should move folders locally when moved in a watched folder', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'testFolder1/a.md': 'Note A',
			'testFolder2/b.md': 'Note B',
			'testFolder2/testFolder3/c.md': 'Note C',
		});

		const watcher = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		await watcher.waitForIdle();

		const moveItemC = waitForNoteChange(item => item.body === 'Note C');
		await fs.move(join(tempDir, 'testFolder2'), join(tempDir, 'testFolder1', 'testFolder2'));
		await moveItemC;

		await waitForTestNoteToBeWritten(tempDir);

		const testFolder1 = await Folder.loadByTitle('testFolder1');
		const testFolder2 = await Folder.loadByTitle('testFolder2');
		expect(testFolder2.parent_id).toBe(testFolder1.id);

		const testFolder3 = await Folder.loadByTitle('testFolder3');
		expect(testFolder3.parent_id).toBe(testFolder2.id);

		const noteC = await Note.loadByTitle('c');
		expect(noteC.parent_id).toBe(testFolder3.id);

		// None of the folders should be deleted by the move.
		expect(testFolder1.deleted_time).toBe(0);
		expect(testFolder2.deleted_time).toBe(0);
		expect(testFolder3.deleted_time).toBe(0);
		expect(noteC.deleted_time).toBe(0);
	});

	test('should update notes remotely when updated locally', async () => {
		const tempDir = await createTempDir();

		const note = await Note.save({ title: 'Test note', body: '', parent_id: '' });
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await verifyDirectoryMatches(tempDir, {
			'Test note.md': `---\ntitle: Test note\nid: ${note.id}\n---\n\n`,
		});

		await Note.save({ title: 'Test note', body: 'New body', id: note.id });
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'Test note.md': `---\ntitle: Test note\nid: ${note.id}\n---\n\nNew body`,
		});
	});

	test('should rename folders locally when renamed remotely with .folder.yml', async () => {
		const tempDir = await createTempDir();
		const folder1 = await Folder.save({ title: 'Test', parent_id: '' });
		const folder2 = await Folder.save({ title: 'Test 2', parent_id: '' });
		const note1 = await Note.save({ parent_id: folder2.id, title: 'Note' });

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await mirror.waitForIdle();
		await verifyDirectoryMatches(tempDir, {
			'Test/.folder.yml': `title: Test\nid: ${folder1.id}\n`,
			'Test 2/.folder.yml': `title: Test 2\nid: ${folder2.id}\n`,
			'Test 2/Note.md': `---\ntitle: Note\nid: ${note1.id}\n---\n\n`,
		});

		await fs.writeFile(join(tempDir, 'Test', '.folder.yml'), `title: Updated\nid: ${folder1.id}`, 'utf8');

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		expect(await Folder.load(folder1.id)).toMatchObject({
			parent_id: '',
			title: 'Updated',
			deleted_time: 0, // Should not be deleted
		});

		await verifyDirectoryMatches(tempDir, {
			'Updated/.folder.yml': `title: Updated\nid: ${folder1.id}`,
			'Test 2/.folder.yml': `title: Test 2\nid: ${folder2.id}\n`,
			'Test 2/Note.md': `---\ntitle: Note\nid: ${note1.id}\n---\n\n`,
		});
	});

	test('should rename notes remotely when renamed locally', async () => {
		const tempDir = await createTempDir();
		const folder = await Folder.save({ title: 'Test folder', parent_id: '' });
		const note1 = await Note.save({ parent_id: folder.id, title: 'Note' });
		const note2 = await Note.save({ parent_id: folder.id, title: 'Note' });
		const note3 = await Note.save({ parent_id: folder.id, title: 'Test note' });

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'Test folder/.folder.yml': `title: Test folder\nid: ${folder.id}\n`,
			'Test folder/Note.md': `---\ntitle: Note\nid: ${note1.id}\n---\n\n`,
			'Test folder/Note--1.md': `---\ntitle: Note\nid: ${note2.id}\n---\n\n`,
			'Test folder/Test note.md': `---\ntitle: Test note\nid: ${note3.id}\n---\n\n`,
		});

		let renameTask = waitForNoteChange();
		await Note.save({ id: note1.id, title: 'Renamed' });
		await renameTask;
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'Test folder/.folder.yml': `title: Test folder\nid: ${folder.id}\n`,
			'Test folder/Renamed.md': `---\ntitle: Renamed\nid: ${note1.id}\n---\n\n`,
			'Test folder/Note--1.md': `---\ntitle: Note\nid: ${note2.id}\n---\n\n`,
			'Test folder/Test note.md': `---\ntitle: Test note\nid: ${note3.id}\n---\n\n`,
		});

		renameTask = waitForNoteChange();
		await Note.save({ id: note2.id, title: 'Renamed' });
		await renameTask;
		renameTask = waitForNoteChange();
		await Note.save({ id: note3.id, title: 'Renamed' });
		await renameTask;
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'Test folder/.folder.yml': `title: Test folder\nid: ${folder.id}\n`,
			'Test folder/Renamed.md': `---\ntitle: Renamed\nid: ${note1.id}\n---\n\n`,
			'Test folder/Renamed--1.md': `---\ntitle: Renamed\nid: ${note2.id}\n---\n\n`,
			'Test folder/Renamed--2.md': `---\ntitle: Renamed\nid: ${note3.id}\n---\n\n`,
		});

		renameTask = waitForNoteChange();
		await Note.save({ id: note3.id, parent_id: '' });
		await renameTask;
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'Test folder/.folder.yml': `title: Test folder\nid: ${folder.id}\n`,
			'Test folder/Renamed.md': `---\ntitle: Renamed\nid: ${note1.id}\n---\n\n`,
			'Test folder/Renamed--1.md': `---\ntitle: Renamed\nid: ${note2.id}\n---\n\n`,
			'Renamed.md': `---\ntitle: Renamed\nid: ${note3.id}\n---\n\n`,
		});
	});

	test('should add metadata to folders when created remotely', async () => {
		const tempDir = await createTempDir();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		await mirror.waitForIdle();

		await fs.mkdir(join(tempDir, 'Test'));
		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const folder = await Folder.loadByTitle('Test');
		expect(folder).toMatchObject({ title: 'Test' });

		await verifyDirectoryMatches(tempDir, {
			'Test/.folder.yml': `title: Test\nid: ${folder.id}\n`,
		});
	});

	// TODO: Can we assign a new ID in this case? If so, it might require a heuristic to determine
	// whether or not the file is being duplicated or moved.
	test('should delete originals when a note with an existing ID is created', async () => {
		const tempDir = await createTempDir();
		const noteId = (await Note.save({ title: 'note', parent_id: '' })).id;

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'note.md': `---\ntitle: note\nid: ${noteId}\n---\n\n`,
		});

		const noteChangeTask = waitForNoteChange();
		await fs.writeFile(join(tempDir, 'Same-id note.md'), `---\ntitle: Same-id note\nid: ${noteId}\n---\n\nTest`, 'utf-8');
		await noteChangeTask;

		const noteCopy = await Note.loadByTitle('Same-id note');
		await verifyDirectoryMatches(tempDir, {
			'Same-id note.md': `---\ntitle: Same-id note\nid: ${noteCopy.id}\n---\n\nTest`,
		});
		expect(noteCopy.id).toBe(noteId);
	});

	test('should replace links in a file when changed in its note', async () => {
		const tempDir = await createTempDir();
		const note1Id = (await Note.save({ title: 'note1', parent_id: '', body: 'Test' })).id;
		const note2Id = (await Note.save({ title: 'note2', parent_id: '', body: `[Test](:/${note1Id})` })).id;
		const note3Id = (await Note.save({ title: 'note3', parent_id: '', body: `[Test](:/${note2Id})` })).id;

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		await mirror.waitForIdle();

		await Note.save({ id: note2Id, body: `[Test](:/${note3Id})` });

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'note1.md': `---\ntitle: note1\nid: ${note1Id}\n---\n\nTest`,
			'note2.md': `---\ntitle: note2\nid: ${note2Id}\n---\n\n[Test](./note3.md)`,
			'note3.md': `---\ntitle: note3\nid: ${note3Id}\n---\n\n[Test](./note2.md)`,
		});

		await Note.save({ id: note3Id, title: 'note3 updated' });

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'note1.md': `---\ntitle: note1\nid: ${note1Id}\n---\n\nTest`,
			'note2.md': `---\ntitle: note2\nid: ${note2Id}\n---\n\n[Test](./note3 updated.md)`,
			'note3 updated.md': `---\ntitle: note3 updated\nid: ${note3Id}\n---\n\n[Test](./note2.md)`,
		});
	});

	test('should replace links in a note when changed in its file', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note1.md': '---\ntitle: note1\n---\n\n# Test\n\n[other note](./foo/a.md)',
			'note2.md': '---\ntitle: note2\n---\n\n# Test\n\n[Another note](./foo/a.md), and [another](./note1.md)',
			'foo/a.md': '---\ntitle: NoteA\n---\n\n[first](../note.md)',
			'foo/b.md': '---\ntitle: NoteB\n---\n\n[first](./a.md)',
		});

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		await mirror.waitForIdle();

		const note1 = await Note.loadByTitle('note1');
		const noteA = await Note.loadByTitle('NoteA');
		expect(note1).toMatchObject({
			parent_id: '',
			title: 'note1',
			body: `# Test\n\n[other note](:/${noteA.id})`,
		});

		const note2 = await Note.loadByTitle('note2');

		// Updating links in a file should also update the links in the database
		await fs.writeFile(join(tempDir, 'note2.md'), `---\ntitle: note2\nid: ${note2.id}\n---\n\n[Test](./foo/b.md), [Test 2](./foo/a.md)`, 'utf8');
		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const noteB = await Note.loadByTitle('NoteB');
		expect(await Note.load(note2.id)).toMatchObject({
			parent_id: '',
			title: 'note2',
			body: `[Test](:/${noteB.id}), [Test 2](:/${noteA.id})`,
		});

		await verifyDirectoryMatches(tempDir, {
			'note1.md': `---\ntitle: note1\nid: ${note1.id}\n---\n\n# Test\n\n[other note](./foo/a.md)`,
			'note2.md': `---\ntitle: note2\nid: ${note2.id}\n---\n\n[Test](./foo/b.md), [Test 2](./foo/a.md)`,
			'foo/a.md': `---\ntitle: NoteA\nid: ${noteA.id}\n---\n\n[first](../note.md)`,
			'foo/b.md': `---\ntitle: NoteB\nid: ${noteB.id}\n---\n\n[first](./a.md)`,
			'foo/.folder.yml': `title: foo\nid: ${noteB.parent_id}\n`,
		});
	});

	test('should replace links in a file when link target is renamed in the database', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note1.md': '---\ntitle: note1\n---\n\n[note a](./folder/a.md), [note b](./folder/b.md)',
			'folder/a.md': '---\ntitle: a\n---\n\n[first](../note1.md)',
			'folder/b.md': '---\ntitle: b\n---\n\n[first](./a.md)',
		});

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const folder = await Folder.loadByTitle('folder');
		const note1 = await Note.loadByTitle('note1');
		const noteA = await Note.loadByTitle('a');
		const noteB = await Note.loadByTitle('b');

		expect(note1).toMatchObject({
			title: 'note1',
			parent_id: '',
			body: `[note a](:/${noteA.id}), [note b](:/${noteB.id})`,
		});
		expect(noteB).toMatchObject({
			title: 'b',
			parent_id: folder.id,
			body: `[first](:/${noteA.id})`,
		});

		await Note.save({ id: noteB.id, title: 'c' });
		await Note.save({ id: noteB.id, title: 'note-c' });
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'folder/a.md': `---\ntitle: a\nid: ${noteA.id}\n---\n\n[first](../note1.md)`,
			'folder/note-c.md': `---\ntitle: note-c\nid: ${noteB.id}\n---\n\n[first](./a.md)`,
			'folder/.folder.yml': `title: folder\nid: ${folder.id}\n`,
			'note1.md': `---\ntitle: note1\nid: ${note1.id}\n---\n\n[note a](./folder/a.md), [note b](./folder/note-c.md)`,
		});

		await Note.save({ id: noteA.id, title: 'note-a-test' });
		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'folder/note-a-test.md': `---\ntitle: note-a-test\nid: ${noteA.id}\n---\n\n[first](../note1.md)`,
			'folder/note-c.md': `---\ntitle: note-c\nid: ${noteB.id}\n---\n\n[first](./note-a-test.md)`,
			'folder/.folder.yml': `title: folder\nid: ${folder.id}\n`,
			'note1.md': `---\ntitle: note1\nid: ${note1.id}\n---\n\n[note a](./folder/note-a-test.md), [note b](./folder/note-c.md)`,
		});
	});

	test('renaming a folder with .folder.yml should also rewrite links', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note1.md': '---\ntitle: note1\n---\n\n# Test\n\n[other note](./original/note2.md)',
			'original/note2.md': '---\ntitle: note2\n---\n\n[first](../note1.md)',
			'original/note3.md': '---\ntitle: note3\n---\n\n[second](./note2.md)',
			'original/sub/note4.md': '---\ntitle: note4\n---\n\n[second](../note2.md), [third](../note3.md)',
		});

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const note1 = await Note.loadByTitle('note1');
		const note2 = await Note.loadByTitle('note2');
		const note3 = await Note.loadByTitle('note3');
		const note4 = await Note.loadByTitle('note4');
		await fs.writeFile(join(tempDir, 'original', '.folder.yml'), `title: Renamed\nid: ${note2.parent_id}\n`);

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const expectedDirectoryContent = {
			'note1.md': `---\ntitle: note1\nid: ${note1.id}\n---\n\n# Test\n\n[other note](./Renamed/note2.md)`,
			'Renamed/note2.md': `---\ntitle: note2\nid: ${note2.id}\n---\n\n[first](../note1.md)`,
			'Renamed/note3.md': `---\ntitle: note3\nid: ${note3.id}\n---\n\n[second](./note2.md)`,
			'Renamed/sub/note4.md': `---\ntitle: note4\nid: ${note4.id}\n---\n\n[second](../note2.md), [third](../note3.md)`,
			'Renamed/sub/.folder.yml': `title: sub\nid: ${note4.parent_id}\n`,
			'Renamed/.folder.yml': `title: Renamed\nid: ${note2.parent_id}\n`,
		};
		await verifyDirectoryMatches(tempDir, expectedDirectoryContent);

		// Shouldn't change after a full sync
		await mirror.fullSync();
		await verifyDirectoryMatches(tempDir, expectedDirectoryContent);
	});

	test.each([
		{ hasParent: false },
		{ hasParent: true },
	])('moving a link source in the database should update its outgoing links in the file system (%j)', async ({ hasParent }) => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'resources/resource-1.txt': 'test resource',
			'folder2/note1.md': '---\ntitle: note1\n---\n\n[other note](../folder1/note2.md), [r](../resources/resource-1.txt)',
			'folder1/note2.md': '---\ntitle: note2\n---\n\n[link](../folder2/note1.md), [resource](../resources/resource-1.txt)',
		});

		const baseId = hasParent ? (await Folder.save({ title: 'root', parent_id: '' })).id : '';
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, baseId);

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		// Move folder1
		let folder1 = await Folder.loadByTitle('folder1');
		folder1 = await Folder.save({ ...folder1, title: 'renamed' });

		const folder2 = await Folder.loadByTitle('folder2');
		const note2 = await Note.loadByTitle('note2');
		let note1 = await Note.loadByTitle('note1');

		expect(note1.parent_id).toBe(folder2.id);
		expect(note2.parent_id).toBe(folder1.id);
		expect(folder1.parent_id).toBe(baseId);
		expect(folder2.parent_id).toBe(baseId);

		const resource = await Resource.loadByTitle('resource-1');
		expect(resource).toBeTruthy();

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'resources/resource-1.txt': 'test resource',
			'resources/resource-1.txt.metadata.yml': `title: resource-1\nid: ${resource.id}\n`,
			'renamed/.folder.yml': `title: renamed\nid: ${folder1.id}\n`,
			'renamed/note2.md': `---\ntitle: note2\nid: ${note2.id}\n---\n\n[link](../folder2/note1.md), [resource](../resources/resource-1.txt)`,
			'folder2/.folder.yml': `title: folder2\nid: ${folder2.id}\n`,
			'folder2/note1.md': `---\ntitle: note1\nid: ${note1.id}\n---\n\n[other note](../renamed/note2.md), [r](../resources/resource-1.txt)`,
		});

		// Move note1
		note1 = await Note.save({ ...note1, title: 'note1', parent_id: baseId });

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'resources/resource-1.txt': 'test resource',
			'resources/resource-1.txt.metadata.yml': `title: resource-1\nid: ${resource.id}\n`,
			'renamed/.folder.yml': `title: renamed\nid: ${folder1.id}\n`,
			'renamed/note2.md': `---\ntitle: note2\nid: ${note2.id}\n---\n\n[link](../note1.md), [resource](../resources/resource-1.txt)`,
			'folder2/.folder.yml': `title: folder2\nid: ${folder2.id}\n`,
			'note1.md': `---\ntitle: note1\nid: ${note1.id}\n---\n\n[other note](./renamed/note2.md), [r](./resources/resource-1.txt)`,
		});

		// Internal links should still be database links
		expect(await Folder.loadByTitle('renamed')).toMatchObject({
			parent_id: baseId,
			id: folder1.id,
		});
		expect(await Note.loadByTitle('note1')).toMatchObject({
			parent_id: baseId,
			id: note1.id,
			body: `[other note](:/${note2.id}), [r](:/${resource.id})`,
		});
		expect(await Note.loadByTitle('note2')).toMatchObject({
			parent_id: folder1.id,
			id: note2.id,
			body: `[link](:/${note1.id}), [resource](:/${resource.id})`,
		});
	});

	test('should fix invalid note IDs', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note.md': '---\ntitle: note\nid: notAnId\n---\n\nTest',
		});

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const note = await Note.loadByTitle('note');
		expect(note.id).not.toBe('notAnId');
		expect(note.id).toMatch(/^[a-z0-9]{32}$/);

		await verifyDirectoryMatches(tempDir, {
			'note.md': `---\ntitle: note\nid: ${note.id}\n---\n\nTest`,
		});

		await fs.writeFile(join(tempDir, 'note2.md'), '---\ntitle: note2\nid: not-an-id\n---\n\nTest', 'utf-8');

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const note2 = await Note.loadByTitle('note2');
		expect(note2.id).toMatch(/^[a-z0-9]{32}$/);

		// TODO: Should it also write the fixed ID to disc?
		// await verifyDirectoryMatches(tempDir, {
		// 	'note.md': `---\ntitle: note\nid: ${note.id}\n---\n\nTest`,
		// 	'note2.md': `---\ntitle: note2\nid: ${note2.id}\n---\n\nTest`,
		// });
	});

	test('should fix invalid folder IDs', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'folder/.folder.yml': 'title: folder\nid: invalid',
			'folder/note.md': '---\ntitle: note\nid: e393d2f435dc4eae8f4dc690055c7960\n---\n\nTest',
		});

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const folder = await Folder.loadByTitle('folder');
		expect(folder.id).toMatch(/^[a-z0-9]{32}$/);

		const note = await Note.loadByTitle('note');
		expect(note.id).toBe('e393d2f435dc4eae8f4dc690055c7960');

		await verifyDirectoryMatches(tempDir, {
			'folder/note.md': `---\ntitle: note\nid: ${note.id}\n---\n\nTest`,
			'folder/.folder.yml': `title: folder\nid: ${folder.id}\n`,
		});

		await fs.writeFile(join(tempDir, 'folder', '.folder.yml'), 'title: folder\nid: invalid-again', 'utf-8');

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		expect(await Folder.loadByTitle('folder')).toMatchObject({
			id: folder.id,
			title: folder.title,
			created_time: folder.created_time,
		});

		// TODO: Also write changed ID to disc?
		// await verifyDirectoryMatches(tempDir, {
		// 	'folder/note.md': `---\ntitle: note\nid: ${note.id}\n---\n\nTest`,
		// 	'folder/.folder.yml': `title: folder\nid: ${folder.id}\n`,
		// });
	});

	test('should add new local resources from disc', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'folder/.folder.yml': 'title: folder\nid: some-id',
			'folder/note.md': '---\ntitle: note\nid: e393d2f435dc4eae8f4dc690055c7960\n---\n\n[resource](../resources/a-text-file.txt)',
			'resources/a-text-file.txt': 'Test!',
		});

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const note = await Note.loadByTitle('note');
		const resource = await Resource.loadByTitle('a-text-file');

		expect(note.body).toBe(`[resource](:/${resource.id})`);

		// Write, then check, three more resource-note pairs.
		for (let i = 0; i < 3; i++) {
			await fs.writeFile(join(tempDir, 'resources', `new-resource-${i}.txt`), 'New resource', 'utf8');
			await fs.writeFile(join(tempDir, `new-${i}.md`), `---\ntitle: new-${i}\n---\nResource: [resource](./resources/new-resource-${i}.txt)\n`, 'utf8');
		}

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		for (let i = 0; i < 3; i++) {
			const newResource = await Resource.loadByTitle(`new-resource-${i}`);
			if (!newResource) throw new Error(`Resource new-resource-${i} does not exist.`);

			expect(await Note.loadByTitle(`new-${i}`)).toMatchObject({
				title: `new-${i}`,
				body: `Resource: [resource](:/${newResource.id})\n`,
			});

			expect(await fs.readFile(Resource.fullPath(newResource), 'utf8')).toBe('New resource');
		}
	});

	test('should update remote resources when changed locally', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note.md': '---\ntitle: note\nid: e393d2f435dc4eae8f4dc690055c7960\n---\n\n[resource](./resources/a-text-file.txt)',
			'resources/a-text-file.txt': 'Test!',
		});

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const resource = await Resource.loadByTitle('a-text-file');
		const localPath = Resource.fullPath(resource);
		expect(await fs.readFile(localPath, 'utf8')).toBe('Test!');

		await fs.writeFile(localPath, 'Updated.', 'utf8');
		await Resource.save({ ...resource, blob_updated_time: Date.now() });

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		expect(await fs.readFile(join(tempDir, 'resources', 'a-text-file.txt'), 'utf8')).toBe('Updated.');
		expect(await fs.readFile(join(tempDir, 'resources', 'a-text-file.txt.metadata.yml'), 'utf8')).toBe(`title: a-text-file\nid: ${resource.id}\n`);
	});

	test.each(['test.txt', 'test.evil'])('should not duplicate a resource that was added while mirroring after restarting (%s)', async (filename) => {
		const tempDir = await createTempDir();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await createFilesFromPathRecord(tempDir, {
			[`resources/${filename}`]: 'Test',
			'note.md': `[link](./resources/${filename})`,
		});
		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const [resource] = await Resource.all();
		for (let i = 0; i < 2; i++) {
			expect(await directoryToPathRecord(tempDir)).toMatchObject({
				[`resources/${filename}`]: 'Test',
				[`resources/${filename}.metadata.yml`]: `title: test\nid: ${resource.id}\n`,
			});
			expect(await Resource.all()).toMatchObject([{ id: resource.id }]);

			await FolderMirroringService.instance().reset();
			await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		}

		expect((await fs.readdir(join(tempDir, 'resources'))).sort()).toEqual([filename, `${filename}.metadata.yml`]);
		const linkedIds = await Note.linkedResourceIds((await Note.all())[0].body);
		expect(linkedIds).toEqual([resource.id]);
	});

	test('should not duplicate a note that was added while mirroring after restarting', async () => {
		const tempDir = await createTempDir();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await fs.writeFile(join(tempDir, 'note.md'), '---\ntitle: note\ntags:\n  - test\n---\n\nTest');
		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const note = await Note.loadByTitle('note');
		expect(await directoryToPathRecord(tempDir)).toEqual({
			// Should preserve unsupported front matter
			'note.md': `---\nid: ${note.id}\ntitle: note\ntags:\n  - test\n---\n\nTest`,
		});

		await FolderMirroringService.instance().reset();
		await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		expect(Object.keys(await directoryToPathRecord(tempDir))).toEqual(['note.md']);
		expect((await Note.all()).filter(n => !n.deleted_time)).toMatchObject([{ id: note.id, title: 'note', body: 'Test' }]);
	});

	test.each([
		{ label: 'change', events: [DirectoryWatchEventType.Change] },
		{ label: 'replacement', events: [DirectoryWatchEventType.Unlink, DirectoryWatchEventType.Add] },
	])('should add the ID again if removed by an external editor (reported as a $label)', async ({ events }) => {
		using watcher = mockDirectoryWatcher();
		const tempDir = await createTempDir();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		const notePath = join(tempDir, 'note.md');
		const saveFile = async (content: string, events: DirectoryWatchEventType[]) => {
			await fs.writeFile(notePath, content);
			for (const event of events) watcher.emit(event, notePath);
			await mirror.waitForIdle();
		};

		await saveFile('First', [DirectoryWatchEventType.Add]);
		const { id } = await Note.loadByTitle('note');

		for (const content of ['Second', 'Second', 'Third']) {
			await saveFile(content, events);
			expect(await Note.all()).toMatchObject([{ id, title: 'note', body: content, deleted_time: 0 }]);
			expect(await directoryToPathRecord(tempDir)).toEqual({
				'note.md': `---\ntitle: note\nid: ${id}\n---\n\n${content}`,
			});
		}
	});

	test('should add .bin to a potentially harmful file when its content is changed in Joplin', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note.md': '[link](./resources/tool.exe)',
			'resources/tool.exe': 'From disk',
		});

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const [resource] = await Resource.all();
		await fs.writeFile(Resource.fullPath(resource), 'From Joplin');
		await Resource.save({ ...resource, blob_updated_time: Date.now() });

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const files = await directoryToPathRecord(tempDir);
		expect(Object.keys(files).sort()).toEqual(['note.md', 'resources/tool.exe.bin', 'resources/tool.exe.bin.metadata.yml']);
		expect(files['resources/tool.exe.bin']).toBe('From Joplin');
		expect(files['note.md']).toContain('[link](./resources/tool.exe.bin)');
		expect(await Resource.all()).toMatchObject([{ id: resource.id, file_extension: 'exe' }]);
		expect(await Note.loadByTitle('note')).toMatchObject({ body: `[link](:/${resource.id})` });
	});

	test.each(['renamed.txt', 'Resource.txt'])('should keep the metadata of a resource when renamed in Joplin (to %s)', async (newName) => {
		const { id, tempDir, mirror } = await mirrorTestResource();

		await Resource.save({ id, title: newName, filename: newName });
		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		expect((await fs.readdir(join(tempDir, 'resources'))).sort()).toEqual([newName, `${newName}.metadata.yml`]);
		expect(await fs.readFile(join(tempDir, 'resources', `${newName}.metadata.yml`), 'utf8')).toBe(`title: ${newName}\nid: ${id}\n`);
	});

	test.each([
		{ hasParent: false },
		// Previously, the resources directory could be deleted as "moved to a different parent"
		// when items were added, but only if a non-root folder was being synced.
		{ hasParent: true },
	])('should copy new resources to remote when added locally (%#)', async ({ hasParent }) => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'note.md': '---\ntitle: note\nid: e383d2f435dc4eae8f4dc690055c7960\n---\n\nTest note',
		});

		const baseFolderId = hasParent ? (await Folder.save({ title: 'parent', parent_id: '' })).id : '';
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, baseFolderId);

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		let note = await Note.loadByTitle('note');
		note = await shim.attachFileToNote(note, `${supportDir}/sample.txt`, { position: note.body.length });
		expect(note.id).toBe('e383d2f435dc4eae8f4dc690055c7960');
		expect(note.parent_id).toBe(baseFolderId);

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const resource = await Resource.loadByTitle('sample.txt');

		await verifyDirectoryMatches(tempDir, {
			'resources/sample.txt': 'just testing',
			'resources/sample.txt.metadata.yml': `title: ${resource.title}\nid: ${resource.id}\n`,
			'note.md': '---\ntitle: note\nid: e383d2f435dc4eae8f4dc690055c7960\n---\n\nTest note[sample.txt](./resources/sample.txt)',
		});
	});

	test('should update resource metadata locally when changed remotely', async () => {
		const tempDir = await createTempDir();
		await createFilesFromPathRecord(tempDir, {
			'resources/resource.js': 'function foo() {}',
			'note.md': '---\ntitle: note\n---\n\nA [js file](./resources/resource.js).',
		});

		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		const resource = await Resource.loadByTitle('resource');
		const note = await Note.loadByTitle('note');

		await verifyDirectoryMatches(tempDir, {
			'resources/resource.js': 'function foo() {}',
			'resources/resource.js.metadata.yml': `title: resource\nid: ${resource.id}\n`,
			'note.md': `---\ntitle: note\nid: ${note.id}\n---\n\nA [js file](./resources/resource.js).`,
		});

		await fs.writeFile(join(tempDir, 'resources', 'resource.js.metadata.yml'), `title: resource-renamed\nid: ${resource.id}\nocr_text: 'This JS file has OCR text!'\n`);

		await waitForTestNoteToBeWritten(tempDir);
		await mirror.waitForIdle();

		expect(await Resource.load(resource.id)).toMatchObject({
			id: resource.id,
			title: 'resource-renamed',
			ocr_text: 'This JS file has OCR text!',
		});
	});

	test.each([
		{
			label: 'a note is moved twice',
			changedPath: 'B/Note.md',
			firstChange: ({ noteId, folderBId }: SampleItemIds) => Note.save({ id: noteId, parent_id: folderBId }),
			secondChange: ({ noteId, folderAId }: SampleItemIds) => Note.save({ id: noteId, parent_id: folderAId }),
			expectedNote: { title: 'Note', body: 'Test', parent: 'A' },
			expectedPath: 'A/Note.md',
		},
		{
			label: 'a note is edited twice',
			changedPath: 'A/Note.md',
			firstChange: ({ noteId }: SampleItemIds) => Note.save({ id: noteId, body: 'First' }),
			secondChange: ({ noteId }: SampleItemIds) => Note.save({ id: noteId, body: 'Second' }),
			expectedNote: { title: 'Note', body: 'Second', parent: 'A' },
			expectedPath: 'A/Note.md',
		},
		{
			label: 'a completed to-do is edited twice',
			changedPath: 'A/Note.md',
			firstChange: ({ noteId }: SampleItemIds) => Note.save({
				id: noteId, body: 'First', is_todo: 1, todo_completed: 1234567, todo_due: 2345678, latitude: 12.345, longitude: -1.5,
			}),
			secondChange: ({ noteId }: SampleItemIds) => Note.save({ id: noteId, body: 'Second' }),
			expectedNote: { title: 'Note', body: 'Second', parent: 'A' },
			expectedPath: 'A/Note.md',
		},
		{
			label: 'a folder is renamed twice',
			changedPath: 'First/.folder.yml',
			firstChange: ({ folderAId }: SampleItemIds) => Folder.save({ id: folderAId, title: 'First' }),
			secondChange: ({ folderAId }: SampleItemIds) => Folder.save({ id: folderAId, title: 'Second' }),
			expectedNote: { title: 'Note', body: 'Test', parent: 'Second' },
			expectedPath: 'Second/Note.md',
		},
		{
			label: 'the parent folder of a changed note is renamed',
			changedPath: 'A/Note.md',
			firstChange: ({ noteId }: SampleItemIds) => Note.save({ id: noteId, body: 'First' }),
			secondChange: ({ folderAId }: SampleItemIds) => Folder.save({ id: folderAId, title: 'Renamed' }),
			expectedNote: { title: 'Note', body: 'First', parent: 'Renamed' },
			expectedPath: 'Renamed/Note.md',
		},
	])('should not undo changes when notified of its own writes: $label', async ({ changedPath, firstChange, secondChange, expectedNote, expectedPath }) => {
		const tempDir = await createTempDir();
		const folderAId = (await Folder.save({ title: 'A', parent_id: '' })).id;
		const folderBId = (await Folder.save({ title: 'B', parent_id: '' })).id;
		const noteId = (await Note.save({ title: 'Note', body: 'Test', parent_id: folderAId })).id;
		const ids = { folderAId, folderBId, noteId };

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await firstChange(ids);
		await mirror.waitForIdle();

		// The watcher reports the first change just before the second change is made
		watcher.emit(DirectoryWatchEventType.Add, join(tempDir, changedPath));
		watcher.emit(DirectoryWatchEventType.Change, join(tempDir, changedPath));
		await secondChange(ids);
		await mirror.waitForIdle();

		const note = await Note.load(noteId);
		const parent = await Folder.load(note.parent_id);
		expect({ title: note.title, body: note.body, parent: parent.title }).toEqual(expectedNote);
		expect(await fs.readFile(join(tempDir, expectedPath), 'utf8')).toContain(expectedNote.body);
	});

	test('should update the database when only the created time changes in a file', async () => {
		const tempDir = await createTempDir();
		const note = await Note.save({ title: 'Note', body: 'Test', parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		const notePath = join(tempDir, 'Note.md');
		await fs.writeFile(notePath, `---\ntitle: Note\nid: ${note.id}\ncreated: 2020-01-02 03:04:05Z\n---\n\nTest`);
		watcher.emit(DirectoryWatchEventType.Change, notePath);
		await mirror.waitForIdle();

		expect((await Note.load(note.id)).user_created_time).toBe(Date.UTC(2020, 0, 2, 3, 4, 5));
	});

	test.each([
		{ label: 'a BOM', prefix: '\uFEFF', lineEnding: '\n' },
		{ label: 'CRLF line endings', prefix: '', lineEnding: '\r\n' },
		{ label: 'a BOM and CRLF line endings', prefix: '\uFEFF', lineEnding: '\r\n' },
	])('should load notes from files with $label', async ({ prefix, lineEnding }) => {
		const tempDir = await createTempDir();
		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		const id = '1234567890abcdef1234567890abcdef';
		const lines = ['---', 'title: Title', `id: ${id}`, '---', '', 'Line 1', 'Line 2'];
		const notePath = join(tempDir, 'note.md');
		await fs.writeFile(notePath, prefix + lines.join(lineEnding));
		watcher.emit(DirectoryWatchEventType.Add, notePath);
		await mirror.waitForIdle();

		expect(await Note.load(id)).toMatchObject({ title: 'Title', body: 'Line 1\nLine 2' });
	});

	test.each([
		{ label: 'LF', body: 'Line 1\nLine 2' },
		{ label: 'CRLF', body: 'Line 1\r\nLine 2' },
	])('should not save a note that uses $label when only the line endings of its file change', async ({ body }) => {
		const tempDir = await createTempDir();
		const { id } = await Note.save({ title: 'Note', body, parent_id: '' });
		const originalNote = await Note.load(id);

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		const notePath = join(tempDir, 'Note.md');
		const fileContent = await fs.readFile(notePath, 'utf8');
		for (const lineEnding of ['\r\n', '\n']) {
			await fs.writeFile(notePath, fileContent.replace(/\r?\n/g, lineEnding));
			watcher.emit(DirectoryWatchEventType.Change, notePath);
			await mirror.waitForIdle();
			expect(await Note.load(id)).toEqual(originalNote);

			await mirror.fullSync();
			expect(await Note.load(id)).toEqual(originalNote);
		}
	});

	test('should update links when the link target is renamed before the watcher reports earlier changes', async () => {
		const tempDir = await createTempDir();
		const target = await Note.save({ title: 'target', body: '', parent_id: '' });
		const source = await Note.save({ title: 'source', body: `[link](:/${target.id})`, parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		const sourcePath = join(tempDir, 'source.md');

		for (const title of ['renamed 1', 'renamed 2']) {
			await Note.save({ id: target.id, title });
			await mirror.waitForIdle();
			expect(await fs.readFile(sourcePath, 'utf8')).toContain(`[link](./${title}.md)`);
		}

		// Editing the file should preserve the link
		await fs.appendFile(sourcePath, ' edited');
		watcher.emit(DirectoryWatchEventType.Change, sourcePath);
		await mirror.waitForIdle();
		expect((await Note.load(source.id)).body).toBe(`[link](:/${target.id}) edited`);
	});

	test('should not undo changes to a note when a note it links to is renamed', async () => {
		const tempDir = await createTempDir();
		const target = await Note.save({ title: 'target', body: '', parent_id: '' });
		const source = await Note.save({ title: 'source', body: `[link](:/${target.id})`, parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		const sourcePath = join(tempDir, 'source.md');
		watcher.emit(DirectoryWatchEventType.Add, sourcePath);
		await mirror.waitForIdle();

		await Note.save({ id: target.id, title: 'renamed' });
		await Note.save({ id: source.id, body: `[link](:/${target.id}) edited` });
		await mirror.waitForIdle();

		expect((await Note.load(source.id)).body).toBe(`[link](:/${target.id}) edited`);
		expect(await fs.readFile(sourcePath, 'utf8')).toContain('[link](./renamed.md) edited');
	});

	test.each([
		DirectoryWatchEventType.Add,
		DirectoryWatchEventType.Change,
	])('should rename a folder on disk when its .folder.yml title changes (event type: %s)', async (eventType) => {
		const tempDir = await createTempDir();
		const folder = await Folder.save({ title: 'Original', parent_id: '' });
		await Note.save({ title: 'Note', body: '', parent_id: folder.id });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		const folderInfoPath = join(tempDir, 'Original', '.folder.yml');
		await fs.writeFile(folderInfoPath, `title: Updated\nid: ${folder.id}\n`);
		watcher.emit(eventType, folderInfoPath);
		await mirror.waitForIdle();

		expect((await Folder.load(folder.id)).title).toBe('Updated');
		expect(await fs.pathExists(join(tempDir, 'Updated', 'Note.md'))).toBe(true);
		expect(await fs.pathExists(join(tempDir, 'Original'))).toBe(false);
	});

	test.each([
		{ targetType: 'note', targetPath: 'target.md', loadTarget: () => Note.loadByTitle('target') },
		{ targetType: 'resource', targetPath: 'resources/target.txt', loadTarget: () => Resource.loadByTitle('target') },
	])('should update links in the database when a missing link target is added ($targetType)', async ({ targetPath, loadTarget }) => {
		const tempDir = await createTempDir();
		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		const sourcePath = join(tempDir, 'source.md');
		await fs.writeFile(sourcePath, `[link](./${targetPath})`);
		watcher.emit(DirectoryWatchEventType.Add, sourcePath);
		await mirror.waitForIdle();
		const source = await Note.loadByTitle('source');

		await fs.outputFile(join(tempDir, targetPath), 'test');
		watcher.emit(DirectoryWatchEventType.Add, join(tempDir, targetPath));
		// Changes made before the event is handled should be preserved
		await Note.save({ id: source.id, body: `${source.body} edited` });
		await mirror.waitForIdle();

		const target = await loadTarget();
		expect((await Note.load(source.id)).body).toBe(`[link](:/${target.id}) edited`);
		expect(await fs.readFile(sourcePath, 'utf8')).toContain(`[link](./${targetPath}) edited`);
	});

	test('should preserve the completion time when the file of a completed to-do is edited', async () => {
		const tempDir = await createTempDir();
		const completedTime = Date.UTC(2020, 1, 2, 3, 4, 5);
		const { id } = await Note.save({ title: 'Task', body: 'Test', is_todo: 1, todo_completed: completedTime, parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		const notePath = join(tempDir, 'Task.md');
		await fs.appendFile(notePath, ' edited');
		watcher.emit(DirectoryWatchEventType.Change, notePath);
		await mirror.waitForIdle();

		expect(await Note.load(id)).toMatchObject({ body: 'Test edited', todo_completed: completedTime });
	});

	test.each([
		{
			label: 'the resource file was written by the mirror',
			changedPath: 'resources/resource.txt',
			newMetadataTitle: 'resource',
		},
		{
			label: 'the metadata file was written by the mirror',
			changedPath: 'resources/resource.txt.metadata.yml',
			newMetadataTitle: 'resource',
		},
		{
			label: 'the title was changed in the metadata file',
			changedPath: 'resources/resource.txt.metadata.yml',
			newMetadataTitle: 'New title',
		},
	])('should not undo changes to the content of a resource when $label', async ({ changedPath, newMetadataTitle }) => {
		const tempDir = await createTempDir();
		const sourcePath = join(await createTempDir(), 'resource.txt');
		const updateContent = async (id: string, content: string) => {
			await fs.writeFile(sourcePath, content);
			await Resource.updateResourceBlobContent(id, sourcePath);
		};

		await fs.writeFile(sourcePath, 'Original');
		const { id } = await shim.createResourceFromPath(sourcePath, { title: 'resource' });
		await Note.save({ title: 'Note', body: `[resource](:/${id})`, parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		await updateContent(id, 'First');
		await mirror.waitForIdle();

		await fs.writeFile(join(tempDir, 'resources/resource.txt.metadata.yml'), `title: ${newMetadataTitle}\nid: ${id}\n`);
		watcher.emit(DirectoryWatchEventType.Change, join(tempDir, changedPath));
		await updateContent(id, 'Second');
		await mirror.waitForIdle();

		const resource = await Resource.load(id);
		expect(resource.title).toBe(newMetadataTitle);
		expect(await fs.readFile(Resource.fullPath(resource), 'utf8')).toBe('Second');
		expect(await fs.readFile(join(tempDir, 'resources/resource.txt'), 'utf8')).toBe('Second');
	});

	test.each([
		{
			label: 'the file changes again',
			secondChange: (_id: string, resourcePath: string) => fs.writeFile(resourcePath, 'Second'),
			expected: { title: 'resource', content: 'Second' },
		},
		{
			label: 'the metadata file changes',
			secondChange: (id: string, resourcePath: string) => fs.writeFile(`${resourcePath}.metadata.yml`, `title: Renamed\nid: ${id}\n`),
			expected: { title: 'Renamed', content: 'First' },
		},
		{
			label: 'the file changes again and the title changes in Joplin',
			secondChange: async (id: string, resourcePath: string) => {
				await fs.writeFile(resourcePath, 'Second');
				await Resource.save({ id, title: 'Renamed' });
			},
			expected: { title: 'Renamed', content: 'Second' },
		},
	])('should not undo changes made just after a resource file is saved to the database: $label', async ({ secondChange, expected }) => {
		using watcher = mockDirectoryWatcher();
		const { id, tempDir, mirror, resourcePath } = await mirrorTestResource();

		const copyMock = jest.spyOn(shim.fsDriver(), 'copy').mockImplementationOnce(async (source, target) => {
			await fs.copy(source, target);
			await secondChange(id, resourcePath);
		});
		await fs.writeFile(resourcePath, 'First');
		watcher.emit(DirectoryWatchEventType.Change, resourcePath);
		await mirror.waitForIdle();
		copyMock.mockRestore();

		const resourceFiles = (await fs.readdir(join(tempDir, 'resources'))).filter(name => !name.endsWith('.metadata.yml'));
		expect(resourceFiles).toHaveLength(1);
		const newResourcePath = join(tempDir, 'resources', resourceFiles[0]);
		watcher.emit(DirectoryWatchEventType.Change, newResourcePath);
		await mirror.waitForIdle();

		const resource = await Resource.load(id);
		expect(resource.title).toBe(expected.title);
		expect(await fs.readFile(Resource.fullPath(resource), 'utf8')).toBe(expected.content);
		expect(await fs.readFile(newResourcePath, 'utf8')).toBe(expected.content);
	});

	test('should not undo a change to a resource metadata file made just after an earlier change is saved to the database', async () => {
		using watcher = mockDirectoryWatcher();
		const { id, mirror, resourcePath } = await mirrorTestResource();
		const metadataPath = `${resourcePath}.metadata.yml`;
		const writeTitle = (title: string) => fs.writeFile(metadataPath, `title: ${title}\nid: ${id}\n`);

		const saveMock = mockNextSave(Resource, () => writeTitle('Second'));
		await writeTitle('First');
		watcher.emit(DirectoryWatchEventType.Change, metadataPath);
		await mirror.waitForIdle();
		saveMock.mockRestore();

		watcher.emit(DirectoryWatchEventType.Change, metadataPath);
		await mirror.waitForIdle();

		expect((await Resource.load(id)).title).toBe('Second');
		expect(await fs.readFile(metadataPath, 'utf8')).toContain('title: Second');
	});

	test.each([
		{ action: 'edited', newParent: 'A', firstChange: 'file' },
		{ action: 'edited', newParent: 'A', firstChange: 'database' },
		{ action: 'moved', newParent: 'B', firstChange: 'file' },
		{ action: 'moved', newParent: 'B', firstChange: 'database' },
	])('should not undo changes made in Joplin to fields missing from a file when the file is $action (previous change: $firstChange)', async ({ newParent, firstChange }) => {
		const tempDir = await createTempDir();
		const folderA = await Folder.save({ title: 'A', parent_id: '' });
		await Folder.save({ title: 'B', parent_id: '' });
		const { id } = await Note.save({ title: 'Note', body: 'Test', is_todo: 1, parent_id: folderA.id });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		const originalPath = join(tempDir, 'A', 'Note.md');
		if (firstChange === 'file') {
			await fs.appendFile(originalPath, ' 1');
			watcher.emit(DirectoryWatchEventType.Change, originalPath);
		} else {
			await Note.save({ id, body: 'Test 1' });
		}
		await mirror.waitForIdle();

		const joplinChanges = { order: 1234, source_url: 'https://example.com/', todo_due: Date.UTC(2030, 1, 2) };
		await Note.save({ id, ...joplinChanges });
		await mirror.waitForIdle();

		const newPath = join(tempDir, newParent, 'Note.md');
		await fs.rename(originalPath, newPath);
		await fs.appendFile(newPath, ' 2');
		watcher.emit(DirectoryWatchEventType.Add, newPath);
		await mirror.waitForIdle();

		const note = await Note.load(id);
		expect(note).toMatchObject({ ...joplinChanges, body: 'Test 1 2' });
		expect((await Folder.load(note.parent_id)).title).toBe(newParent);
	});

	test('should not undo a change to the file of a completed to-do made just after an earlier change is saved to the database', async () => {
		const tempDir = await createTempDir();
		// Files store completion times without milliseconds
		const completedTime = Date.UTC(2020, 1, 2, 3, 4, 5, 678);
		const { id } = await Note.save({ title: 'Task', body: 'Test', is_todo: 1, todo_completed: completedTime, parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		const notePath = join(tempDir, 'Task.md');

		const saveMock = mockNextSave(Note, () => fs.appendFile(notePath, ' 2'));
		await fs.appendFile(notePath, ' 1');
		watcher.emit(DirectoryWatchEventType.Change, notePath);
		await mirror.waitForIdle();
		saveMock.mockRestore();

		watcher.emit(DirectoryWatchEventType.Change, notePath);
		await mirror.waitForIdle();

		expect((await Note.load(id)).body).toBe('Test 1 2');
	});

	test.each([
		{ label: 'permanently deleted', toTrash: false },
		{ label: 'moved to the trash', toTrash: true },
	])('should remove files without errors when items are $label just after being saved', async ({ toTrash }) => {
		const tempDir = await createTempDir();
		const folder = await Folder.save({ title: 'folder', parent_id: '' });
		await Note.save({ title: 'child', body: '', parent_id: folder.id });
		const note = await Note.save({ title: 'note', body: '', parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		const newNote = await Note.save({ title: 'new', body: '', parent_id: '' });
		await Note.save({ id: note.id, body: 'Updated' });
		await Folder.save({ id: folder.id, title: 'renamed' });
		await Note.batchDelete([newNote.id, note.id], { toTrash });
		await Folder.delete(folder.id, { toTrash });

		// waitForIdle rejects if handling an event fails
		await mirror.waitForIdle();
		watcher.emit(DirectoryWatchEventType.Unlink, join(tempDir, 'note.md'));
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {});
	});

	test('should remove files when items are moved out of the mirrored folder', async () => {
		const tempDir = await createTempDir();
		const mirroredFolder = await Folder.save({ title: 'mirrored' });
		const otherFolder = await Folder.save({ title: 'other' });
		const subfolder = await Folder.save({ title: 'subfolder', parent_id: mirroredFolder.id });
		const child = await Note.save({ title: 'child', body: 'Child', parent_id: subfolder.id });
		const note = await Note.save({ title: 'note', body: 'Note', parent_id: mirroredFolder.id });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, mirroredFolder.id);

		await Note.save({ id: note.id, parent_id: otherFolder.id });
		await Folder.save({ id: subfolder.id, parent_id: otherFolder.id });
		await mirror.waitForIdle();
		await verifyDirectoryMatches(tempDir, {});

		// Removing the files should not affect the moved items
		watcher.emit(DirectoryWatchEventType.Unlink, join(tempDir, 'note.md'));
		watcher.emit(DirectoryWatchEventType.Unlink, join(tempDir, 'subfolder', 'child.md'));
		watcher.emit(DirectoryWatchEventType.Unlink, join(tempDir, 'subfolder'));
		await mirror.waitForIdle();

		expect(await Note.load(note.id)).toMatchObject({ body: 'Note', parent_id: otherFolder.id, deleted_time: 0 });
		expect(await Folder.load(subfolder.id)).toMatchObject({ parent_id: otherFolder.id, deleted_time: 0 });
		expect(await Note.load(child.id)).toMatchObject({ body: 'Child', parent_id: subfolder.id, deleted_time: 0 });
	});

	test.each([
		{ label: 'moved to the trash', removeFolder: (id: string, _otherFolderId: string) => Folder.delete(id, { toTrash: true }) },
		{ label: 'moved out of the mirrored folder', removeFolder: (id: string, otherFolderId: string) => Folder.save({ id, parent_id: otherFolderId }) },
	])('should keep unsupported files when their folder is $label', async ({ removeFolder }) => {
		const tempDir = await createTempDir();
		const mirroredFolder = await Folder.save({ title: 'mirrored' });
		const otherFolder = await Folder.save({ title: 'other' });
		const folder = await Folder.save({ title: 'folder', parent_id: mirroredFolder.id });
		const subfolder = await Folder.save({ title: 'subfolder', parent_id: folder.id });
		await Note.save({ title: 'note', body: '', parent_id: subfolder.id });
		const emptyFolder = await Folder.save({ title: 'empty', parent_id: folder.id });
		await Note.save({ title: 'note', body: '', parent_id: emptyFolder.id });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, mirroredFolder.id);
		await createFilesFromPathRecord(tempDir, {
			'folder/subfolder/photo.raw': 'Not mirrored',
			// Created automatically by macOS. Should not prevent the folder from being removed.
			'folder/empty/.DS_Store': '',
		});

		await removeFolder(folder.id, otherFolder.id);
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, { 'folder/subfolder/photo.raw': 'Not mirrored' });
		expect(await fs.pathExists(join(tempDir, 'folder', 'empty'))).toBe(false);

		// Should not create new notebooks for the remaining folders
		watcher.emit(DirectoryWatchEventType.Unlink, join(tempDir, 'folder', '.folder.yml'));
		watcher.emit(DirectoryWatchEventType.Unlink, join(tempDir, 'folder', 'subfolder', '.folder.yml'));
		await mirror.waitForIdle();
		expect(await Folder.all({ fields: ['id'], includeDeleted: true })).toHaveLength(5);
	});

	test.each([
		{
			label: 'renaming a note',
			saveItem: (noteId: string, _folderId: string) => Note.save({ id: noteId, title: 'new' }),
			expectedPath: 'new--1.md',
		},
		{
			label: 'adding a note',
			saveItem: (_noteId: string, _folderId: string) => Note.save({ title: 'new', parent_id: '' }),
			expectedPath: 'new--1.md',
		},
		{
			label: 'renaming a folder',
			saveItem: (_noteId: string, folderId: string) => Folder.save({ id: folderId, title: 'new' }),
			expectedPath: 'new--1/child.md',
		},
	])('$label should not replace files that have not been reported by the watcher', async ({ saveItem, expectedPath }) => {
		const tempDir = await createTempDir();
		const note = await Note.save({ title: 'note', body: '', parent_id: '' });
		const folder = await Folder.save({ title: 'folder', parent_id: '' });
		await Note.save({ title: 'child', body: '', parent_id: folder.id });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		const newFiles = {
			'new.md': 'New note',
			'new/note in folder.md': 'New note in folder',
			'new/photo.raw': 'Not mirrored',
		};
		await createFilesFromPathRecord(tempDir, newFiles);

		await saveItem(note.id, folder.id);
		await mirror.waitForIdle();

		expect(await directoryToPathRecord(tempDir)).toMatchObject(newFiles);
		expect(await fs.pathExists(join(tempDir, expectedPath))).toBe(true);

		// The new files should still be added to Joplin
		watcher.emit(DirectoryWatchEventType.Add, join(tempDir, 'new.md'));
		watcher.emit(DirectoryWatchEventType.Add, join(tempDir, 'new'));
		watcher.emit(DirectoryWatchEventType.Add, join(tempDir, 'new', 'note in folder.md'));
		await mirror.waitForIdle();
		expect((await Note.all()).map(note => note.body)).toEqual(expect.arrayContaining(['New note', 'New note in folder']));
		// IDs are added to new notes
		const expectedFiles = Object.entries(newFiles).map(([path, content]) => [path, expect.stringContaining(content)]);
		expect(await directoryToPathRecord(tempDir)).toMatchObject(Object.fromEntries(expectedFiles));
	});

	test('should not mix up the content of resources when a new file has the same name as an attachment', async () => {
		const tempDir = await createTempDir();
		const sourcePath = join(await createTempDir(), 'test.txt');
		await fs.writeFile(sourcePath, 'From Joplin');
		const note = await Note.save({ title: 'note', body: '', parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		// The new file is reported after the attachment is mirrored
		await createFilesFromPathRecord(tempDir, { 'resources/test.txt': 'From disk' });
		await shim.attachFileToNote(note, sourcePath);
		await mirror.waitForIdle();
		watcher.emit(DirectoryWatchEventType.Add, join(tempDir, 'resources', 'test.txt'));
		await mirror.waitForIdle();
		await fs.writeFile(join(tempDir, 'resources', 'test.txt'), 'Edited');
		watcher.emit(DirectoryWatchEventType.Change, join(tempDir, 'resources', 'test.txt'));
		await mirror.waitForIdle();

		const contents = await Promise.all((await Resource.all()).map(resource => fs.readFile(Resource.fullPath(resource), 'utf8')));
		expect(contents.sort()).toEqual(['Edited', 'From Joplin']);
		expect(await directoryToPathRecord(tempDir)).toMatchObject({
			'resources/test.txt': 'Edited',
			'resources/test--1.txt': 'From Joplin',
		});
	});

	test('should ignore changes to hidden files in subfolders', async () => {
		const tempDir = await createTempDir();
		const folder = await Folder.save({ title: 'folder', parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await createFilesFromPathRecord(tempDir, {
			'folder/.git/note.md': 'Not mirrored',
			'folder/.hidden.md': 'Not mirrored',
		});
		for (const path of ['folder/.git', 'folder/.git/note.md', 'folder/.hidden.md']) {
			watcher.emit(DirectoryWatchEventType.Add, join(tempDir, path));
		}
		await mirror.waitForIdle();

		expect(await Folder.all()).toMatchObject([{ id: folder.id }]);
		expect(await Note.all()).toEqual([]);
	});

	test('should keep the content of notes and folders with titles that differ only in case', async () => {
		const tempDir = await createTempDir();
		const upperFolder = await Folder.save({ title: 'FOLDER', parent_id: '' });
		const lowerFolder = await Folder.save({ title: 'folder', parent_id: '' });
		await Note.save({ title: 'NOTE', body: 'Upper', parent_id: '' });
		await Note.save({ title: 'note', body: 'Lower', parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		for (const name of ['FOLDER', 'folder', 'NOTE.md', 'note.md']) {
			watcher.emit(DirectoryWatchEventType.Add, join(tempDir, name));
		}
		await mirror.waitForIdle();

		// Paths depend on whether the file system is case-sensitive
		const fileContents = Object.values(await directoryToPathRecord(tempDir));
		expect(fileContents).toHaveLength(4);
		for (const expected of [upperFolder.id, lowerFolder.id, 'Upper', 'Lower']) {
			expect(fileContents).toContainEqual(expect.stringContaining(expected));
		}
	});

	test('should support changing only the case of a folder\'s title', async () => {
		const tempDir = await createTempDir();
		const folder = await Folder.save({ title: 'folder', parent_id: '' });
		const note = await Note.save({ title: 'note', body: '', parent_id: folder.id });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await Folder.save({ id: folder.id, title: 'Folder' });
		await mirror.waitForIdle();

		// On macOS, the watcher also reports the old name. This should not undo the change.
		watcher.emit(DirectoryWatchEventType.Add, join(tempDir, 'folder'));
		watcher.emit(DirectoryWatchEventType.Add, join(tempDir, 'folder', 'note.md'));
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {
			'Folder/.folder.yml': `title: Folder\nid: ${folder.id}\n`,
			'Folder/note.md': `---\ntitle: note\nid: ${note.id}\n---\n\n`,
		});
	});

	test('should remove files without errors when the mirrored folder is deleted', async () => {
		const tempDir = await createTempDir();
		const mirroredFolder = await Folder.save({ title: 'mirrored' });
		const subfolder = await Folder.save({ title: 'subfolder', parent_id: mirroredFolder.id });
		await Note.save({ title: 'note', body: '', parent_id: mirroredFolder.id });
		await Note.save({ title: 'child', body: '', parent_id: subfolder.id });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, mirroredFolder.id);

		await Folder.delete(mirroredFolder.id, { toTrash: false });

		// waitForIdle rejects if handling an event fails
		await mirror.waitForIdle();
		watcher.emit(DirectoryWatchEventType.Unlink, join(tempDir, 'note.md'));
		await mirror.waitForIdle();

		await verifyDirectoryMatches(tempDir, {});
	});

	test.each([
		{
			label: 'change, unlink',
			events: [
				{ type: DirectoryWatchEventType.Change, path: 'a.md' },
				{ type: DirectoryWatchEventType.Unlink, path: 'b.md' },
			],
		},
		{
			label: 'unlink, change',
			events: [
				{ type: DirectoryWatchEventType.Unlink, path: 'b.md' },
				{ type: DirectoryWatchEventType.Change, path: 'a.md' },
			],
		},
		{
			label: 'unlink both, add',
			events: [
				{ type: DirectoryWatchEventType.Unlink, path: 'a.md' },
				{ type: DirectoryWatchEventType.Unlink, path: 'b.md' },
				{ type: DirectoryWatchEventType.Add, path: 'a.md' },
			],
		},
	])('should only move the replaced note to the trash when a file is replaced with another note\'s file (events: $label)', async ({ events }) => {
		const tempDir = await createTempDir();
		const noteA = await Note.save({ title: 'a', body: 'A', parent_id: '' });
		const noteB = await Note.save({ title: 'b', body: 'B', parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');
		const pathA = join(tempDir, 'a.md');

		await fs.rename(join(tempDir, 'b.md'), pathA);
		for (const { type, path } of events) {
			watcher.emit(type, join(tempDir, path));
			await mirror.waitForIdle();
		}

		expect((await Note.load(noteA.id)).deleted_time).toBeGreaterThan(0);
		expect(await Note.load(noteB.id)).toMatchObject({ body: 'B', deleted_time: 0 });

		// Deleting the file should delete the note that replaced the original
		await fs.remove(pathA);
		watcher.emit(DirectoryWatchEventType.Unlink, pathA);
		await mirror.waitForIdle();
		expect((await Note.load(noteB.id)).deleted_time).toBeGreaterThan(0);
	});

	test.each([
		{
			label: 'change both',
			events: [
				{ type: DirectoryWatchEventType.Change, path: 'a.md' },
				{ type: DirectoryWatchEventType.Change, path: 'b.md' },
			],
		},
		{
			label: 'unlink both, add both',
			events: [
				{ type: DirectoryWatchEventType.Unlink, path: 'a.md' },
				{ type: DirectoryWatchEventType.Unlink, path: 'b.md' },
				{ type: DirectoryWatchEventType.Add, path: 'a.md' },
				{ type: DirectoryWatchEventType.Add, path: 'b.md' },
			],
		},
	])('should not delete notes or files when two files are swapped (events: $label)', async ({ events }) => {
		const tempDir = await createTempDir();
		const noteA = await Note.save({ title: 'a', body: 'A', parent_id: '' });
		const noteB = await Note.save({ title: 'b', body: 'B', parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		const pathA = join(tempDir, 'a.md');
		const pathB = join(tempDir, 'b.md');
		const originalFileA = await fs.readFile(pathA, 'utf8');
		const originalFileB = await fs.readFile(pathB, 'utf8');

		await fs.writeFile(pathA, originalFileB);
		await fs.writeFile(pathB, originalFileA);
		for (const { type, path } of events) {
			watcher.emit(type, join(tempDir, path));
			await mirror.waitForIdle();
		}

		expect(await Note.load(noteA.id)).toMatchObject({ body: 'A', deleted_time: 0 });
		expect(await Note.load(noteB.id)).toMatchObject({ body: 'B', deleted_time: 0 });
		await verifyDirectoryMatches(tempDir, { 'a.md': originalFileB, 'b.md': originalFileA });
	});

	test('should not delete notes or files when a file is replaced with a copy of another note\'s file', async () => {
		const tempDir = await createTempDir();
		const noteA = await Note.save({ title: 'a', body: 'A', parent_id: '' });
		const noteB = await Note.save({ title: 'b', body: 'B', parent_id: '' });

		using watcher = mockDirectoryWatcher();
		const mirror = await FolderMirroringService.instance().mirrorFolder(tempDir, '');

		await fs.copy(join(tempDir, 'b.md'), join(tempDir, 'a.md'));
		watcher.emit(DirectoryWatchEventType.Change, join(tempDir, 'a.md'));
		await mirror.waitForIdle();

		expect((await Note.load(noteA.id)).deleted_time).toBe(0);
		expect((await Note.load(noteB.id)).deleted_time).toBe(0);
		expect(await fs.pathExists(join(tempDir, 'b.md'))).toBe(true);
	});
});
