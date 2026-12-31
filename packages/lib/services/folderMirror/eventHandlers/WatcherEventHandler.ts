import Logger from '@joplin/utils/Logger';
import { basename, dirname, join, relative, sep } from 'path';
import { ModelType } from '../../../BaseModel';
import { DirectoryWatchEvent, DirectoryWatchEventType } from '../../../fs-driver-base';
import shim from '../../../shim';
import { resourceMetadataExtension, resourcesDirName } from '../constants';
import { noOpActionListeners } from '../ItemTree';
import MirrorContext from './MirrorContext';
import { FolderItem, isFolderItem, isNoteItem, isResourceItem } from '../types';
import debugLogger from '../utils/debugLogger';
import existsWithSameCase from '../utils/existsWithSameCase';
import fieldsMatch from '../utils/fieldsMatch';
import { folderInfoFileName } from '../utils/folderInfo';
import insertNoteId from '../utils/insertNoteId';
import statToItem from '../utils/statToItem';
import withIdLinks from '../utils/withIdLinks';

const logger = Logger.create('FolderMirror/WatcherEventHandler');

// Trees always use "/". Don't use toForwardSlashes: On Linux and macOS, "\" is a valid character in file names.
const toTreePath = (systemPath: string) => systemPath.split(sep).join('/');

// Some files store the metadata of a folder or resource. Changes to these files are handled as changes to that item.
const metadataPathToItemPath = (path: string) => {
	if (basename(path) === folderInfoFileName) {
		path = dirname(path);
	}

	if (path.endsWith(resourceMetadataExtension) && dirname(path) === resourcesDirName) {
		path = path.substring(0, path.length - resourceMetadataExtension.length);
	}

	return path;
};

const differsOnlyInCase = (path1: string, path2: string) => path1 !== path2 && path1.toLowerCase() === path2.toLowerCase();

// Applies changes made in the mirrored directory to Joplin.
export default class WatcherEventHandler {
	public constructor(private context_: MirrorContext) {}

	public async handle(event: DirectoryWatchEvent) {
		const eventPath = toTreePath(relative(this.context_.baseFilePath, event.path));
		if (!eventPath || eventPath === '.') return;

		debugLogger.debug('event', event.type, eventPath);
		debugLogger.group();

		const path = metadataPathToItemPath(eventPath);
		try {
			if (await shim.fsDriver().exists(join(this.context_.baseFilePath, path))) {
				const item = await this.loadItemFromDisk_(path);

				if (!item) {
					debugLogger.debug('Unsupported file type', path);
				} else if (event.type === DirectoryWatchEventType.Unlink) {
					logger.warn(`Path ${path} was marked as unlinked, but still exists.`);
				} else if (await this.isOldCase_(path, item)) {
					debugLogger.debug('Ignoring event for old name', path);
				} else {
					await this.handleFileAddOrChange_(event.type, path, item);
				}
			} else if (this.context_.remoteTree.hasPath(path)) {
				await this.handleFileRemoved_(path);
			}
		} finally {
			debugLogger.groupEnd();
		}
	}

	// Returns true if saving `item`, which was loaded from the file at `path`, would not change anything.
	private async matchesRemoteTree_(path: string, item: FolderItem) {
		if (!item.id || !this.context_.remoteTree.hasPath(path)) return false;

		const knownItem = this.context_.remoteTree.getAtPath(path);
		if (isResourceItem(item)) {
			const hash = await shim.fsDriver().md5File(join(this.context_.baseFilePath, path));
			if (hash !== this.context_.resourceFileHashes.get(item.id)) return false;
		}

		// These fields don't come from the file's content.
		const ignoredFields = ['parent_id', 'updated_time', 'deleted_time', 'mime', 'filename', 'file_extension'];
		// Only fields present in the file can change the database.
		const fields = Object.keys(item).filter(key => !ignoredFields.includes(key));
		return fieldsMatch(withIdLinks(this.context_.remoteLinkTracker, path, knownItem), withIdLinks(this.context_.remoteLinkTracker, path, item), fields);
	}

	// The link tracker needs the links in the remote tree to match those in the file.
	private async updateRemoteTreeLinks_(path: string, item: FolderItem) {
		if (!isNoteItem(item)) return;

		const updatedItem = { ...this.context_.remoteTree.getAtPath(path), body: item.body };
		await this.context_.remoteTree.updateAtPath(path, updatedItem, noOpActionListeners);
	}

	private async loadItemFromDisk_(relativePath: string) {
		let stat = await shim.fsDriver().stat(join(this.context_.baseFilePath, relativePath));
		stat = { ...stat, path: relativePath };

		return await statToItem(this.context_.baseFilePath, stat, this.context_.remoteTree);
	}

	// After changing only the case of a file's name, the watcher can also report its old name. Handling this as a move
	// would undo the change and be reported again, causing an infinite loop.
	private async isOldCase_(path: string, item: FolderItem) {
		if (!item.id || !this.context_.remoteTree.hasId(item.id)) return false;

		const knownPath = this.context_.remoteTree.pathFromId(item.id);
		return differsOnlyInCase(path, knownPath) && !await existsWithSameCase(this.context_.baseFilePath, path);
	}

	// Checks whether the file at the ID's path (e.g. ./note.md) still has the same id.
	private async fileOnDiskHasSameId_(id: string, newPath: string) {
		if (!this.context_.remoteTree.hasId(id)) return false;

		const knownPath = this.context_.remoteTree.pathFromId(id);
		// existsWithSameCase is slow in large folders, so only use it when necessary.
		const exists = differsOnlyInCase(knownPath, newPath)
			? await existsWithSameCase(this.context_.baseFilePath, knownPath)
			: await shim.fsDriver().exists(join(this.context_.baseFilePath, knownPath));
		return exists && (await this.loadItemFromDisk_(knownPath))?.id === id;
	}

	private async handleFileAdd_(path: string, item?: FolderItem) {
		if (path === '.') return;

		item ??= await this.loadItemFromDisk_(path);
		if (!item) return; // Unsupported

		// Watcher events are also sent for files written by the mirror. By the time such an event is handled,
		// the database may have newer changes, which must not be replaced with the file's content.
		if (await this.matchesRemoteTree_(path, item)) {
			await this.updateRemoteTreeLinks_(path, item);
			return;
		}

		// Un-deletes the item, if it's already present in the database.
		item = { ...item, deleted_time: 0 };

		debugLogger.debug('handleAdd at', path);
		debugLogger.group();

		// Add parent dirs
		await this.handleFileAdd_(dirname(path));

		item = await this.context_.localTree.processItem(null, item, this.context_.modifyLocalFrom(path));

		let writeToDisk = false;
		if (item.type_ === ModelType.Folder) {
			// When folders are added remotely, we often need to update/correct the metadata.
			// Avoid writing to disk otherwise as it can fire add events.
			writeToDisk = !await shim.fsDriver().exists(join(this.context_.baseFilePath, path, folderInfoFileName));
		}

		// Handle the case where a note is duplicated and has metadata with an
		// already-in-use ID. Creating a new ID for the new item does not work here
		// because of how renaming events are fired. When a file is renamed, it is
		// copied, **then** the original is deleted. As such, we can't assign the new copy
		// a new ID without breaking file renaming.
		if (item.id && this.context_.remoteTree.hasId(item.id)) {
			const remotePath = this.context_.remoteTree.pathFromId(item.id);
			if (
				remotePath !== path
				// If a different item's file is now at the original path (e.g. two files were swapped), it must not be moved.
				&& await this.fileOnDiskHasSameId_(item.id, path)
			) {
				writeToDisk = true;
			}
		}

		if (writeToDisk) {
			await this.context_.remoteTree.processItem(path, item, this.context_.modifyRemoteActions);
		} else {
			await this.context_.remoteTree.processItem(path, item, noOpActionListeners);
		}

		// Without a metadata file, the next full sync would handle the resource as new, since its ID would be unknown.
		if (isResourceItem(item) && !await shim.fsDriver().exists(join(this.context_.baseFilePath, `${path}${resourceMetadataExtension}`))) {
			await this.context_.remoteTree.updateAtPath(path, item, this.context_.modifyRemoteActions);
		}

		debugLogger.groupEnd();
	}

	private async handleFileRemoved_(path: string) {
		const { id, title } = this.context_.remoteTree.getAtPath(path);
		debugLogger.debug(`file for item (title: ${title}) no longer exists at ${path}. Delete`);

		await this.context_.remoteTree.deleteAtPath(path, noOpActionListeners);
		await this.context_.localTree.deleteItemAtId(id, this.context_.modifyLocalFrom(path));
	}

	private async handleFileChange_(path: string, item: FolderItem) {
		if (!item.id && this.context_.remoteTree.hasPath(path)) {
			item.id = this.context_.remoteTree.idAtPath(path);
		}

		// Avoid replacing newer changes in the database (see handleFileAdd_)
		if (await this.matchesRemoteTree_(path, item)) {
			await this.updateRemoteTreeLinks_(path, item);
			return;
		}

		const originalRemoteItem = this.context_.remoteTree.getAtId(item.id);

		item = await this.context_.localTree.processItem(null, item, this.context_.modifyLocalFrom(path));
		await this.context_.remoteTree.processItem(path, item, noOpActionListeners);

		// When a folder or note is renamed in its frontmatter, also update the filename.
		if (item.title !== originalRemoteItem?.title) {
			debugLogger.debug('Optimize remote path');
			await this.context_.remoteTree.optimizeItemPath(item, this.context_.modifyRemoteActions);
			await this.context_.localTree.optimizeItemPath(item, noOpActionListeners);
		}
	}

	// Without an ID, the next full sync would handle the file as a new note.
	private async writeNoteId_(id: string) {
		const path = join(this.context_.baseFilePath, this.context_.remoteTree.pathFromId(id));
		if (!await shim.fsDriver().exists(path)) return;

		const newContent = insertNoteId(await shim.fsDriver().readFile(path, 'utf8'), this.context_.remoteTree.getAtId(id));
		if (newContent) {
			await shim.fsDriver().writeFile(path, newContent, 'utf8');
		} else {
			debugLogger.debug('Unable to add ID to file', path);
		}
	}

	private async handleFileAddOrChange_(eventType: DirectoryWatchEventType.Add|DirectoryWatchEventType.Change, path: string, item: FolderItem) {
		const isMissingNoteId = isNoteItem(item) && !item.id;
		if (isMissingNoteId && this.context_.remoteTree.hasPath(path)) {
			// The ID may have been removed by an external editor that didn't reload the file after the ID was added.
			item = { ...item, id: this.context_.remoteTree.idAtPath(path) };
		}

		const hasDifferentId = item.id && this.context_.remoteTree.hasPath(path) && this.context_.remoteTree.idAtPath(path) !== item.id;
		if (hasDifferentId && !isFolderItem(item)) {
			if (await this.fileOnDiskHasSameId_(item.id, path)) {
				logger.warn(`Skipping ${path}: It has the same ID as ${this.context_.remoteTree.pathFromId(item.id)}. Was the file copied?`);
				return;
			}

			// Another item's file was moved to this path, replacing the original file.
			await this.handleFileRemoved_(path);
		}

		let isNewFile;
		if (eventType === DirectoryWatchEventType.Add) {
			// Changes to existing files are sometimes reported as additions (e.g. just after watching starts on macOS).
			const isExistingItem = item.id && this.context_.remoteTree.hasPath(path) && this.context_.remoteTree.idAtPath(path) === item.id;
			isNewFile = !isExistingItem;
		} else {
			// Replacing a file can be reported as a change, even if the new file's item isn't in the tree.
			isNewFile = !this.context_.remoteTree.hasPath(path) && !this.context_.remoteTree.hasId(item.id);
		}

		if (isNewFile) {
			await this.handleFileAdd_(path, item);
		} else {
			await this.handleFileChange_(path, item);
		}

		if (isMissingNoteId) {
			await this.writeNoteId_(item.id ?? this.context_.remoteTree.idAtPath(path));
		}
	}
}
