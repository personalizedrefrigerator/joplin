import * as fs from 'fs-extra';
import eventManager, { EventName, ItemChangeEvent } from '../../../eventManager';
import { ModelType } from '../../../BaseModel';
import Note from '../../../models/Note';
import { join } from 'path';
import { NoteEntity } from '../../database/types';
import { msleep, setupDatabaseAndSynchronizer, switchClient } from '../../../testing/test-utils';
import reducer, { defaultState } from '../../../reducer';
import { createStore } from 'redux';
import BaseItem from '../../../models/BaseItem';
import FolderMirroringService from '../FolderMirroringService';
import shim from '../../../shim';
import { DirectoryWatchEventType, OnWatchEventListener } from '../../../fs-driver-base';
const md5 = require('md5');


type ShouldMatchItemCallback = (item: NoteEntity)=> boolean;
export const waitForNoteChange = (itemMatcher?: ShouldMatchItemCallback) => {
	return new Promise<void>(resolve => {
		const onResolve = () => {
			eventManager.off(EventName.ItemChange, eventHandler);
			resolve();
		};

		const eventHandler = async (event: ItemChangeEvent) => {
			if (event.itemType !== ModelType.Note) return;

			if (!itemMatcher) {
				onResolve();
			} else if (itemMatcher(await Note.load(event.itemId))) {
				onResolve();
			}
		};

		eventManager.on(EventName.ItemChange, eventHandler);
	});
};

export const waitForTestNoteToBeWritten = async (parentDir: string) => {
	// Push a new writeFile task to the end of the action queue and wait for it.
	const waitForActionsToComplete = waitForNoteChange(item => item.body === 'waitForActionsToComplete');
	const notePath = join(parentDir, 'waitForQueue.md');
	await fs.writeFile(notePath, 'waitForActionsToComplete', 'utf8');
	await waitForActionsToComplete;
	// The mirror adds the ID after saving the note. Removing the file before then could cause it to be created again.
	while (!(await fs.readFile(notePath, 'utf8')).includes('id: ')) {
		await msleep(10);
	}

	const waitForDeleteAction = waitForNoteChange(item => item.body === 'waitForActionsToComplete');
	await fs.remove(notePath);
	await waitForDeleteAction;
};

// Replaces the directory watcher, so that tests control when events are received.
// Load with `using` to restore the original watcher at the end of the test.
export const mockDirectoryWatcher = () => {
	let listener: OnWatchEventListener = () => {};
	const watchMock = jest.spyOn(shim.fsDriver(), 'watchDirectory').mockImplementation(async (_path, onEvent) => {
		listener = onEvent;
		return { close: async () => {} };
	});

	return {
		emit: (type: DirectoryWatchEventType, path: string) => listener({ type, path }),
		[Symbol.dispose]: () => watchMock.mockRestore(),
	};
};

// Allows testing changes made between when an item is saved and when the mirror handles the save.
export const mockNextSave = (model: typeof BaseItem, onSaved: ()=> Promise<void>) => {
	const originalSave = model.save.bind(model);
	return jest.spyOn(model, 'save').mockImplementationOnce(async (item, options) => {
		const result = await originalSave(item, options);
		await onSaved();
		return result;
	});
};

export const setUpFolderMirror = async () => {
	await setupDatabaseAndSynchronizer(1);
	await switchClient(1);

	const testReducer = (state = defaultState, action: unknown) => {
		return reducer(state, action);
	};
	const store = createStore(testReducer);

	BaseItem.dispatch = store.dispatch;

	// Needed for AsyncActionQueue
	jest.useRealTimers();
};

export const resetFolderMirror = async () => {
	await FolderMirroringService.instance().reset();
};

export const mirrorAndWatchFolder = async (folderPath: string, folderId: string) => {
	let uuidCreationCount = 0;
	const createUuid = () => {
		const result = md5(uuidCreationCount++);
		return result;
	};
	return await FolderMirroringService.instance().mirrorFolder(folderPath, folderId, createUuid);
};
