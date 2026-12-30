import { ModelType } from '../../BaseModel';
import { DirectoryWatchEvent, DirectoryWatcher } from '../../fs-driver-base';
import Folder from '../../models/Folder';
import Note from '../../models/Note';
import shim from '../../shim';
import { serialize } from '../../utils/frontMatter';
import { NoteEntity } from '../database/types';
import { basename, dirname, join } from 'path';
import writeFolderInfo from './utils/folderInfo/writeFolderInfo';
import { FolderItem, ResourceItem, isFolderItem, isNoteItem, isResourceItem } from './types';
import ItemTree, { ActionListeners, AddOrUpdateEvent, noOpActionListeners } from './ItemTree';
import uuid from '../../uuid';
import BaseItem from '../../models/BaseItem';
import AsyncActionQueue from '../../AsyncActionQueue';
import LinkTracker, { LinkType } from './LinkTracker';
import debugLogger from './utils/debugLogger';
import Resource from '../../models/Resource';
import { itemDiffFields, resourceMetadataExtension } from './constants';
import resourceToMetadataYml from './utils/resourceToMetadataYml';
import Logger from '@joplin/utils/Logger';
import fieldsMatch from './utils/fieldsMatch';
import removeMirroredFolder from './utils/removeMirroredFolder';
import isPathAvailableOnDisk from './utils/isPathAvailableOnDisk';
import needsBinExtension from './utils/needsBinExtension';
import MirrorContext, { ResourceFileHashes } from './eventHandlers/MirrorContext';
import DatabaseEventHandler from './eventHandlers/DatabaseEventHandler';
import FullSyncHandler from './eventHandlers/FullSyncHandler';
import WatcherEventHandler from './eventHandlers/WatcherEventHandler';
const { ALL_NOTES_FILTER_ID } = require('../../reserved-ids.js');

// A logger for less verbose logs (debugLogger is for very verbose logging).
const logger = Logger.create('FolderMirror');

const getNoteMd = async (note: NoteEntity) => {
	// const tagIds = [];//noteTags.filter(nt => nt.note_id === note.id).map(nt => nt.tag_id);
	const tagTitles: string[] = [];// tags.filter(t => tagIds.includes(t.id)).map(t => t.title);

	// Note.filter: When loaded from a file, latitude/longitude/altitude are numbers, which can't be serialized.
	const toSave: NoteEntity = Note.filter(note);

	// Avoid including extra metadata TODO
	delete toSave.user_created_time;
	delete toSave.user_updated_time;
	delete toSave.updated_time;
	delete toSave.created_time;

	return serialize(toSave, tagTitles, { includeId: true, replaceResourceLinks: false });
};

// Use before saving to the database: The trees can have old values for fields not in itemDiffFields. Saving these values
// could undo changes made in Joplin, so they're only included if they differ from previousItem (i.e. were changed in the file).
const pickFieldsToSave = <T extends FolderItem> (item: T, previousItem: FolderItem) => {
	const alwaysIncluded: string[] = ['id', 'type_', 'parent_id', 'deleted_time', ...itemDiffFields];
	const entries = Object.entries(item).filter(([key]) => {
		return alwaysIncluded.includes(key) || !fieldsMatch(previousItem, item, [key]);
	});
	return Object.fromEntries(entries) as Partial<T>;
};

enum FolderMirrorEventType {
	FullSync = 'fullSync',
	WatcherEvent = 'watcherEvent',
	DatabaseItemChange = 'dbChange',
}

type LocalChangeEvent = { type: FolderMirrorEventType.DatabaseItemChange; id: string; parentId?: string };
type WatcherEvent = { type: FolderMirrorEventType.WatcherEvent; event: DirectoryWatchEvent };
type FullSyncEvent = { type: FolderMirrorEventType.FullSync };

type ActionQueueEvent = LocalChangeEvent|WatcherEvent|FullSyncEvent;

export default class {

	private watcher_: DirectoryWatcher|null = null;
	private modifyRemoteActions_: ActionListeners;
	private localTree_: ItemTree;
	private remoteTree_: ItemTree;
	private actionQueue_: AsyncActionQueue<ActionQueueEvent>;
	private fullSyncEndListeners_: ((error: unknown)=> void)[] = [];
	private remoteLinkTracker_: LinkTracker;
	private resourceFileHashes_: ResourceFileHashes = new Map();

	private watcherEventHandler_: WatcherEventHandler;
	private databaseEventHandler_: DatabaseEventHandler;
	private fullSyncHandler_: FullSyncHandler;

	private createUuid_: ()=> string = () => uuid.create();

	public constructor(public readonly baseFilePath: string, public readonly baseFolderId: string) {
		if (baseFolderId === ALL_NOTES_FILTER_ID) {
			this.baseFolderId = '';
		}

		const baseItem = { id: this.baseFolderId, type_: ModelType.Folder };

		this.remoteLinkTracker_ = new LinkTracker(this.onLinkTrackerItemUpdate_, this.onLinkResolved_);
		this.localTree_ = new ItemTree(baseItem);
		this.remoteTree_ = new ItemTree(baseItem, this.remoteLinkTracker_.toEventHandlers(LinkType.PathLink));

		this.actionQueue_ = new AsyncActionQueue();
		this.actionQueue_.setCanSkipTaskHandler((current, next) => {
			const currentContext = current.context;
			const nextContext = next.context;
			if (currentContext.type !== next.context.type) return false;

			if (currentContext.type === FolderMirrorEventType.FullSync) {
				return true;
			} else if (currentContext.type === FolderMirrorEventType.DatabaseItemChange) {
				if (currentContext.type !== nextContext.type) throw new Error('Unreachable');

				return currentContext.id === nextContext.id;
			} else {
				return false;
			}
		});

		const onLocalAddOrUpdate = async (item: FolderItem, remotePath: string, isNew: boolean, previousItem: FolderItem) => {
			// Don't save virtual items.
			if (item.virtual) return { ...item };

			// Sometimes, when an item is moved, it is given the deleted flag because it
			// is first unlinked, then moved.
			if (item.deleted_time || !('deleted_time' in item)) {
				debugLogger.debug('onAddOrUpdate/move item from trash');
				item = { ...item, deleted_time: 0 };
			}

			if (isNew && !item.id) {
				// Use the custom UUID creation logic -- this allows consistent in-test
				// ID generation.
				item = { ...item, id: this.createUuid_() };
			}

			let result;
			if (isFolderItem(item)) {
				result = await Folder.save(pickFieldsToSave(item, previousItem), { isNew });
			} else if (isNoteItem(item)) {
				const toSave = {
					...pickFieldsToSave(item, previousItem),
					body: this.remoteLinkTracker_.convertLinkTypes(LinkType.IdLink, item.body, remotePath),
				};
				result = await Note.save(toSave, { isNew });
			} else if (isResourceItem(item)) {
				if (remotePath.endsWith(resourceMetadataExtension)) {
					logger.warn('Attempting to save a metadata file as a new local file. This is probably a mistake. Path:', remotePath);
				}

				// The type isn't always known from the file's name. Set it first, since Resource.fullPath can depend on it.
				if (!item.mime) {
					const savedItem = isNew ? null : await Resource.load(item.id, { fields: ['mime'] });
					item = { ...item, mime: savedItem?.mime || 'application/octet-stream' };
				}

				const toSave = pickFieldsToSave(item, previousItem);

				// Remove filled properties
				delete toSave.parent_id;
				delete toSave.deleted_time;

				const localPath = Resource.fullPath(item);
				const fullRemotePath = join(this.baseFilePath, remotePath);
				const remoteHash = await shim.fsDriver().md5File(fullRemotePath);
				let shouldCopyContent = true;
				if (!isNew && await shim.fsDriver().exists(localPath)) {
					const localHash = await shim.fsDriver().md5File(localPath);
					// If only the local file has changed, it's newer than the remote file.
					const remoteChanged = remoteHash !== this.resourceFileHashes_.get(item.id);
					shouldCopyContent = remoteChanged && remoteHash !== localHash;
				}

				if (shouldCopyContent) {
					toSave.blob_updated_time = item.updated_time;
				} else {
					// The time in the database may be newer
					delete toSave.blob_updated_time;
				}

				result = await Resource.save(toSave, { isNew }) as ResourceItem;

				if (shouldCopyContent) {
					debugLogger.debug('copy changed resource', fullRemotePath, '->', localPath, 'item', result);

					await shim.fsDriver().copy(fullRemotePath, localPath);
				}
				this.resourceFileHashes_.set(result.id, remoteHash);

				// Fill properties that don't exist in the database (but are present for
				// compatibility).
				result.parent_id = item.parent_id;
				result.deleted_time = item.deleted_time;
				// blob_updated_time isn't passed to Resource.save if the content is unchanged. If it were missing here,
				// DatabaseEventHandler would mistake this database update for a user's edit and write it to the mirrored folder.
				result.blob_updated_time ??= item.blob_updated_time;
			}
			return result;
		};

		const modifyLocalFrom = (remotePath: string): ActionListeners => ({
			onAdd: async (event) => {
				// Determine if it's new or not -- the item could be coming from a
				// different (unsynced) folder.
				const item = event.item;
				const isNew = !item.id || !await BaseItem.loadItemById(item.id, { fields: ['id'] });
				debugLogger.debug('onAdd', item.title, isNew ? '[new]' : '[update]');
				// There's no previous item in the tree. Comparing with {} prevents empty fields from replacing values in the database.
				return onLocalAddOrUpdate(event.item, remotePath, isNew, {});
			},
			onUpdate: async (event) => {
				debugLogger.debug('onUpdate', event.item.title);
				const result = await onLocalAddOrUpdate(event.item, remotePath, false, event.previousItem);

				if (isResourceItem(event.item)) {
					if (!isResourceItem(result)) {
						throw new Error(`Invalid state: Item (${event.item.id}) is no longer a resource after being processed by onLocalAddOrUpdate.`);
					}

					// Merge event.item and result:
					// - onLocalAddOrUpdate saves to the database. This can change blob_updated_time, which is used
					//   to determine whether a resource content change happened when receiving item change events from Joplin.
					// - Don't return the full result: result is the item saved to the Joplin database and includes extra fields.
					//   Fields in the tree are included in later saves, so extra fields (e.g. share_id) from the database could undo changes made in Joplin.
					return { ...event.item, blob_updated_time: result.blob_updated_time };
				}
				return undefined;
			},
			onDelete: async ({ item }): Promise<void> => {
				if (item.virtual) return;

				debugLogger.debug('onDelete', item.title);

				if (item.type_ === ModelType.Note) {
					await Note.delete(item.id, { toTrash: true, sourceDescription: 'FileMirroringService' });
				} else if (item.type_ === ModelType.Folder) {
					await Folder.delete(item.id, { toTrash: true, sourceDescription: 'FileMirroringService' });
				} else if (item.type_ === ModelType.Resource) {
					// No action needed -- Joplin resource deletion is managed elsewhere.
				}
			},
			onMove: async ({ movedItem })=> {
				debugLogger.debug('onMove', movedItem.title);
				if (movedItem.virtual) return;

				// Only save what a move can change. The tree may have old values for other fields.
				const toSave = { id: movedItem.id, parent_id: movedItem.parent_id, deleted_time: 0 };
				if (movedItem.type_ === ModelType.Folder) {
					await Folder.save(toSave);
				} else if (movedItem.type_ === ModelType.Note) {
					await Note.save(toSave);
				} else if (movedItem.type_ === ModelType.Resource) {
					// No action needed -- resources don't have a parent ID.
				}
			},
		});

		const writeResourceMetadata = async (path: string, item: FolderItem) => {
			const metadata = resourceToMetadataYml(item, basename(path));
			await shim.fsDriver().writeFile(`${join(baseFilePath, path)}${resourceMetadataExtension}`, metadata, 'utf8');
		};

		const onRemoteAddOrUpdate = async ({ path, item }: AddOrUpdateEvent) => {
			debugLogger.debug('remote.update', path);

			const fullPath = join(baseFilePath, path);
			if (isFolderItem(item)) {
				await shim.fsDriver().mkdir(fullPath);

				// No need to store .folder.yml for virtual folders --- these folders won't be
				// added to Joplin.
				if (!item.virtual) {
					await writeFolderInfo(fullPath, {
						id: item.id,
						icon: item.icon,
						title: item.title,
					});
				}
			} else if (isNoteItem(item)) {
				const toSave = {
					...item,
					body: this.remoteLinkTracker_.convertLinkTypes(LinkType.PathLink, item.body, path),
				};
				await shim.fsDriver().writeFile(fullPath, await getNoteMd(toSave), 'utf8');

				// The link tracker needs the links in the remote tree to match those in the file.
				return toSave;
			} else if (item.type_ === ModelType.Resource) {
				if (fullPath.endsWith(resourceMetadataExtension)) {
					throw new Error('Unsupported path. The .metadata.yml extension is reserved for resource metadata');
				}

				const internalSourcePath = Resource.fullPath(item, false);
				if (!await shim.fsDriver().exists(internalSourcePath)) {
					logger.warn(`Unable to copy resource from internal for item ${item.id}.`);
					await writeResourceMetadata(path, item);
					return item;
				}

				const hash = await shim.fsDriver().md5File(internalSourcePath);
				const mirroredFileExists = await shim.fsDriver().exists(fullPath);
				// If Joplin's copy hasn't changed since the last read or write, the mirrored file may be newer.
				const changedInJoplin = hash !== this.resourceFileHashes_.get(item.id);
				const shouldCopyContent = !mirroredFileExists || (changedInJoplin && hash !== await shim.fsDriver().md5File(fullPath));

				let targetPath = path;
				if (shouldCopyContent && needsBinExtension(basename(path))) {
					// Security: The file was trusted with its old content. The new content could come from another user.
					targetPath = await this.remoteTree_.getUniqueItemPathInParent(dirname(path), item, this.modifyRemoteActions_);
					await this.remoteTree_.move(path, targetPath, mirroredFileExists ? this.modifyRemoteActions_ : noOpActionListeners);
				}

				// IMPORTANT: Write the metadata first. When writing the resource triggers the file watcher,
				//            this allows the item ID to be found.
				// TODO: Remove this workaround & fix the underlying issue.
				await writeResourceMetadata(targetPath, item);

				if (shouldCopyContent) {
					debugLogger.debug('remote.update/copy resource', path, 'from', internalSourcePath, 'to', targetPath, 'id', item.id);
					await shim.fsDriver().copy(internalSourcePath, join(baseFilePath, targetPath));
				}
				// Only update the hash after copying: If copying fails, the file still has its old content.
				this.resourceFileHashes_.set(item.id, hash);
			} else {
				throw new Error(`Cannot handle item with type ${item.type_}`);
			}
			return item;
		};

		this.modifyRemoteActions_ = {
			isPathAvailable: event => isPathAvailableOnDisk(baseFilePath, event),
			onAdd: onRemoteAddOrUpdate,
			onUpdate: onRemoteAddOrUpdate,
			onDelete: async ({ path, item }): Promise<void> => {
				debugLogger.debug('remote.onDelete', path);
				const fullPath = join(baseFilePath, path);
				if (isFolderItem(item)) {
					await removeMirroredFolder(fullPath);
				} else {
					await shim.fsDriver().remove(fullPath);
				}
			},
			onMove: async ({ fromPath, toPath, movedItem, movedWithParent })=> {
				// fsDriver.move is recursive
				if (movedWithParent) return;

				debugLogger.debug('remote.onMove', fromPath, '->', toPath);
				const fullFromPath = join(baseFilePath, fromPath);
				const fullToPath = join(baseFilePath, toPath);

				const sourceExists = await shim.fsDriver().exists(fullFromPath);
				if (!sourceExists && await shim.fsDriver().exists(fullToPath)) {
					debugLogger.debug('remote.onMove/skip -- already done');
				} else {
					if (!sourceExists) {
						throw new Error(`Cannot move -- neither source nor destination exists. Incorrect toPath? ${toPath}`);
					} else if (isResourceItem(movedItem)) {
						// Without its metadata, the file would be handled as a new resource.
						const fromMetadataPath = `${fullFromPath}${resourceMetadataExtension}`;
						if (await shim.fsDriver().exists(fromMetadataPath)) {
							await shim.fsDriver().move(fromMetadataPath, `${fullToPath}${resourceMetadataExtension}`);
						}
						await writeResourceMetadata(toPath, movedItem);
						await shim.fsDriver().move(fullFromPath, fullToPath);
					} else {
						await shim.fsDriver().move(fullFromPath, fullToPath);
					}
				}
			},
		};

		const context: MirrorContext = {
			baseFilePath: this.baseFilePath,
			localTree: this.localTree_,
			remoteTree: this.remoteTree_,
			remoteLinkTracker: this.remoteLinkTracker_,
			modifyLocalFrom,
			modifyRemoteActions: this.modifyRemoteActions_,
			resourceFileHashes: this.resourceFileHashes_,
		};
		this.watcherEventHandler_ = new WatcherEventHandler(context);
		this.databaseEventHandler_ = new DatabaseEventHandler(context);
		this.fullSyncHandler_ = new FullSyncHandler(context, {
			baseFolderId: this.baseFolderId,
			// createUuid_ can change after the constructor runs (see test__setCreateUuid).
			createUuid: () => this.createUuid_(),
		});
	}

	private onLinkTrackerItemUpdate_ = async (updatedItem: FolderItem) => {
		debugLogger.debug('Link tracker item update', updatedItem.title);
		debugLogger.group();
		updatedItem = await this.remoteTree_.processItem(null, updatedItem, this.modifyRemoteActions_);
		// Don't modify the local tree: Links in the database use IDs, so only the file needs to be updated. Saving
		// the note here could undo newer changes in the database.
		await this.localTree_.processItem(null, updatedItem, noOpActionListeners);
		debugLogger.groupEnd();
	};

	private onLinkResolved_ = async (sourceId: string) => {
		if (!this.remoteTree_.hasId(sourceId)) return;

		// Using the database directly here helps make race conditions less likely (and preserves the original :/uuid link
		// format). The localTree_ can lag briefly (>=100ms) behind the database content.
		const note: NoteEntity = await Note.load(sourceId, { fields: ['id', 'body'] });
		if (!note) return;

		const body = this.remoteLinkTracker_.convertLinkTypes(LinkType.IdLink, note.body, this.remoteTree_.pathFromId(sourceId));
		if (body !== note.body) {
			await Note.save({ id: note.id, body });
		}
	};

	public onLocalItemDelete(id: string) {
		if (this.watcher_ && this.localTree_.hasId(id)) {
			this.actionQueue_.push(this.handleQueueAction, { type: FolderMirrorEventType.DatabaseItemChange, id });
		}
	}

	public onLocalItemUpdate(item: FolderItem) {
		if (!this.watcher_) return;

		// Note that we can't skip out-of-tree items at this stage -- it's possible that a parent of the
		// current item will be added by a pending queue action (so we can't check parent/ancestor IDs here).
		this.actionQueue_.push(
			this.handleQueueAction,
			{ type: FolderMirrorEventType.DatabaseItemChange, id: item.id, parentId: item.parent_id },
		);
	}

	public async watch() {
		if (this.watcher_) return;

		let watcherLoaded = false;
		this.watcher_ = await shim.fsDriver().watchDirectory(this.baseFilePath, async (event): Promise<void> => {
			// Skip events from an initial scan, which should already be handled by a full sync.
			if (!watcherLoaded) return;

			this.actionQueue_.push(this.handleQueueAction, { type: FolderMirrorEventType.WatcherEvent, event });
		});
		watcherLoaded = true;
	}

	public async stopWatching() {
		if (this.watcher_) {
			const closePromise = this.watcher_.close();
			this.watcher_ = null;
			await closePromise;
		}
	}

	public async waitForIdle() {
		await this.actionQueue_.waitForAllDone();
	}

	public fullSync() {
		return new Promise<void>((resolve, reject) => {
			this.fullSyncEndListeners_.push((error) => {
				if (error) {
					reject(error);
				} else {
					resolve();
				}
			});

			this.actionQueue_.push(this.handleQueueAction, { type: FolderMirrorEventType.FullSync });
		});
	}

	private async fullSyncTask() {
		let syncError: unknown = null;
		try {
			await this.fullSyncHandler_.handle();
		} catch (error) {
			syncError = error;
			throw error;
		} finally {
			for (const listener of this.fullSyncEndListeners_) {
				listener(syncError);
			}
			this.fullSyncEndListeners_ = [];
		}
	}

	private handleQueueAction = async (context: ActionQueueEvent) => {
		debugLogger.debug('action', context.type);
		switch (context.type) {
		case FolderMirrorEventType.FullSync:
			return this.fullSyncTask();
		case FolderMirrorEventType.DatabaseItemChange:
			return this.databaseEventHandler_.handle(context.id, context.parentId);
		case FolderMirrorEventType.WatcherEvent:
			return this.watcherEventHandler_.handle(context.event);
		default:
		{
			const exhaustivenessCheck: never = context;
			return exhaustivenessCheck;
		}
		}
	};

	public test__setCreateUuid(fn: ()=> string) {
		this.createUuid_ = fn;
	}
}
