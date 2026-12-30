import { dirname, join } from 'path/posix';
import { FolderItem, isNoteItem, isResourceItem } from './types';
import { extname, normalize } from 'path';
import { ModelType } from '../../BaseModel';
import time from '../../time';
import { LinkTrackerWrapper } from './LinkTracker';
import debugLogger from './utils/debugLogger';
import encodeTitle, { encodeCharacter } from './utils/encodeTitle';
import needsBinExtension from './utils/needsBinExtension';

export interface AddOrUpdateEvent {
	path: string;
	item: FolderItem;
}

export interface UpdateEvent extends AddOrUpdateEvent {
	previousItem: FolderItem;
}

export interface MoveEvent {
	fromPath: string;
	toPath: string;
	movedItem: FolderItem;
	// True if a parent folder was moved, rather than the item itself
	movedWithParent: boolean;
}

export interface DeleteEvent {
	path: string;
	item: FolderItem;
}

export interface PathCheckEvent {
	path: string;
	item: FolderItem;
	// Set when renaming an existing item
	currentPath?: string;
}

interface PathCheckListener {
	// Allows avoiding paths that are in use, but not by an item in the tree
	isPathAvailable?(event: PathCheckEvent): Promise<boolean>;
}

export interface AddActionListener extends PathCheckListener {
	onAdd(event: AddOrUpdateEvent): Promise<FolderItem|void>;
}

interface MoveActionListener extends PathCheckListener {
	onMove(event: MoveEvent): Promise<void>;
}

interface UpdateActionListener {
	// Applies the update to the database or filesystem. If the saved item is different (e.g. its links
	// were converted to paths), the updated item can be returned to store it in the tree.
	onUpdate(event: UpdateEvent): Promise<FolderItem|void>;
}

interface DeleteActionListener {
	onDelete(event: DeleteEvent): Promise<void>;
}

export type ActionListeners = AddActionListener&MoveActionListener&UpdateActionListener&DeleteActionListener;

export const noOpActionListeners: ActionListeners = {
	onAdd: async ()=>{},
	onMove: async ()=>{},
	onUpdate: async ()=>{},
	onDelete: async ()=>{},
};

export default class ItemTree {
	private pathToItem_: Map<string, FolderItem> = new Map();
	private idToPath_: Map<string, string> = new Map();

	public constructor(private baseItem: FolderItem, private linkTracker?: LinkTrackerWrapper) {
		this.linkTracker?.setTree(this);
		this.resetData();
	}

	public resetData() {
		this.pathToItem_.clear();
		this.idToPath_.clear();
		this.linkTracker?.reset();

		this.pathToItem_.set('.', this.baseItem);
		this.idToPath_.set(this.baseItem.id, '.');
	}

	public hasPath(path: string) {
		return this.pathToItem_.has(normalize(path));
	}

	public hasId(id: string) {
		return this.idToPath_.has(id);
	}

	public pathFromId(id: string) {
		if (!this.idToPath_.has(id)) {
			throw new Error(`Entity with id ${id} not found.`);
		}
		return this.idToPath_.get(id);
	}

	public getAtPath(path: string) {
		path = normalize(path);

		if (!this.pathToItem_.has(path)) {
			throw new Error(`No item found at path ${path}`);
		}
		return this.pathToItem_.get(path);
	}

	public getAtId(id: string) {
		return this.getAtPath(this.pathFromId(id));
	}

	public idAtPath(path: string) {
		path = normalize(path);
		return this.getAtPath(path).id;
	}

	public async getUniqueItemPathInParent(parentPath: string, item: FolderItem, listeners: PathCheckListener, currentPath?: string) {
		let baseName = encodeTitle(item.title) || 'Untitled';
		let extension = '';
		if (isNoteItem(item)) {
			extension = '.md';
		} else if (isResourceItem(item)) {
			// Prefer filename and file_extension, when available.
			extension = item.file_extension ?? extname(item.filename ?? '');
			if (extension && !extension.startsWith('.')) {
				extension = `.${extension}`;
			}

			baseName = item.filename ? item.filename : baseName;
			if (baseName.endsWith(extension)) {
				baseName = baseName.substring(0, baseName.length - extension.length);
			}
		}

		const isAvailable = async (path: string) => {
			if (path === currentPath) return true;
			if (this.hasPath(path)) return false;
			return !listeners.isPathAvailable || await listeners.isPathAvailable({ path, item, currentPath });
		};

		let filename;
		let path;
		let counter = 0;
		do {
			// Duplicated items are given a --1, --2, --3 suffix. This is chosen over
			// (1), (2), (3), because the latter make markdown link parsing more difficult.
			filename = `${baseName}${counter ? `--${counter}` : ''}${extension}`;
			// - Hidden files are ignored when loading items from disk.
			// - Security: A resource's `filename` can come from another user, and must not be able to move the item into a different folder.
			filename = filename.replace(/^\.|[\\/]/g, encodeCharacter);
			path = join(parentPath, filename);
			if (isResourceItem(item) && path !== currentPath && needsBinExtension(filename)) {
				path = `${path}.bin`;
			}
			counter++;
		} while (!await isAvailable(path));

		return path;
	}

	public async addItemTo(parentPath: string, item: FolderItem, listeners: AddActionListener): Promise<FolderItem> {
		parentPath = normalize(parentPath);
		if (!this.pathToItem_.has(parentPath)) {
			throw new Error(`Can't add item ${item.id}:${item.title} to parent with path ${parentPath} -- parent is not present.`);
		}

		const path = await this.getUniqueItemPathInParent(parentPath, item, listeners);
		return this.addItemAt(path, item, listeners);
	}

	public async addItemAt(path: string, item: FolderItem, listeners: AddActionListener) {
		path = normalize(path);
		this.checkRep_();

		if (this.pathToItem_.has(path)) {
			throw new Error(`Can't set item ${item.id}:${item.title} at path ${path} -- that path is already present.`);
		}
		if (!item.type_) {
			throw new Error(`Can't add an item without a type_ (adding ${item.id} to path ${path}).`);
		}

		const parentId = this.idAtPath(dirname(path));
		item = { ...item, parent_id: parentId };

		const updatedItem = await listeners.onAdd({ path, item });
		if (updatedItem) {
			item = updatedItem;
		}
		if (!item.id) {
			throw new Error(`Can't add item without an ID (added to path ${path}).`);
		}
		if (item.parent_id !== parentId) {
			throw new Error(`Changed parent ID (${item.parent_id}->${parentId})`);
		}
		if (this.idToPath_.has(item.id)) {
			throw new Error(`ID already taken (${item.id}, title: ${item.title}@${path})`);
		}
		if (item.deleted_time) {
			throw new Error(`Cannot add a deleted item to the tree (${item.title}@${path})`);
		}
		this.checkRep_();

		this.pathToItem_.set(path, item);
		this.idToPath_.set(item.id, path);

		await this.linkTracker?.onItemUpdate(item);
		this.checkRep_();

		return item;
	}

	public moveToParent(itemId: string, newParentId: string, listeners: MoveActionListener) {
		return this.move(this.pathFromId(itemId), this.pathFromId(newParentId), listeners);
	}

	public async move(baseFromPath: string, baseToPath: string, listeners: MoveActionListener): Promise<void> {
		// Some actions need to be done for every item, but **after** the full tree has been moved.
		// These actions should be added to stabilizeCallbacks.
		type OnStabilizeCallback = ()=> Promise<void>;
		const stabilizeCallbacks: OnStabilizeCallback[] = [];

		const moveInternal = async (fromPath: string, toPath: string, movedWithParent: boolean) => {
			fromPath = normalize(fromPath);
			toPath = normalize(toPath);
			this.checkRep_();

			let item = this.getAtPath(fromPath);

			let toParentPath;
			if (!this.hasPath(toPath)) {
				toParentPath = dirname(toPath);
			} else if (this.getAtPath(toPath).type_ === ModelType.Folder) {
				toParentPath = toPath;
				toPath = await this.getUniqueItemPathInParent(toParentPath, item, listeners);
			} else {
				throw new Error(`Cannot move item from ${fromPath} to ${toPath} -- cannot make item a child of a non-folder.`);
			}
			if (toPath.startsWith(`${fromPath}/`)) {
				throw new Error(`Cannot move item from ${fromPath} to ${toPath} -- cannot move a folder into itself.`);
			}

			// Handle the case where an item is being moved from the trash.
			if (item.deleted_time) {
				item = { ...item, deleted_time: 0 };
			}

			const toParentId = this.idAtPath(toParentPath);

			this.pathToItem_.delete(fromPath);
			this.pathToItem_.set(toPath, item);
			this.idToPath_.set(item.id, toPath);

			await listeners.onMove({
				fromPath,
				toPath,
				movedItem: { ...item, parent_id: toParentId },
				movedWithParent,
			});

			const canHaveChildren = item.type_ === ModelType.Folder;
			if (canHaveChildren) {
				// Handle the case where an item starts with path but is not a child of it
				const prefix = fromPath.endsWith('/') ? fromPath : `${fromPath}/`;
				for (const [path] of this.items()) {
					if (path.startsWith(prefix) && path !== prefix) {
						const childToPath = join(toPath, path.substring(prefix.length));
						await moveInternal(path, childToPath, true);
					}
				}
			}

			// .onItemMove assumes an up-to-date tree. Call it after the tree has
			// finished updating.
			stabilizeCallbacks.push(() => {
				return this.linkTracker?.onItemMove(item, fromPath, toPath);
			});
		};

		await moveInternal(baseFromPath, baseToPath, false);

		this.checkRep_();

		for (const callback of stabilizeCallbacks) {
			await callback();
		}

		this.checkRep_();
	}

	public deleteItemAtId(id: string, listeners: DeleteActionListener) {
		return this.deleteAtPath(this.pathFromId(id), listeners);
	}

	public deleteAtPath(path: string, listeners: DeleteActionListener): Promise<void> {
		path = normalize(path);
		if (!this.hasPath(path)) {
			throw new Error(`Cannot delete item at non-existent path ${path}`);
		}
		this.checkRep_();

		const item = this.getAtPath(path);

		const canHaveChildren = item.type_ === ModelType.Folder;
		const childPromises: Promise<void>[] = [];
		if (canHaveChildren) {
			// Handle the case where an item starts with path but is not a child of it
			// (e.g. this/is/a/test2 is not a child of this/is/a/test).
			const prefix = path.endsWith('/') ? path : `${path}/`;
			for (const [path] of this.items()) {
				if (path.startsWith(prefix) && path !== prefix) {
					childPromises.push(this.deleteAtPath(path, listeners));
				}
			}
		}

		this.idToPath_.delete(item.id);
		this.pathToItem_.delete(path);
		this.checkRep_();

		// To avoid race conditions, only become async after updating the tree.
		const notifyListeners = async () => {
			// Folders can only be removed from disk after their contents.
			await Promise.all(childPromises);
			await listeners.onDelete({ path, item });
		};
		return notifyListeners();
	}

	public async updateAtPath(path: string, newItem: FolderItem, listeners: UpdateActionListener) {
		path = normalize(path);
		const existingItem = this.getAtPath(path);
		newItem = { ...existingItem, ...newItem };
		if (newItem.id !== existingItem.id) {
			throw new Error(`Cannot change an item's ID in an update call (${existingItem.id}->${newItem.id}). Use .move instead.`);
		}
		if (newItem.type_ !== existingItem.type_) {
			throw new Error(`Cannot change an item's type in an update call (${existingItem.type_}->${newItem.type_})`);
		}

		newItem.updated_time = time.unixMs();
		this.pathToItem_.set(path, newItem);
		await this.linkTracker?.onItemUpdate(newItem);
		this.checkRep_();

		const updatedItem = await listeners.onUpdate({ path, item: newItem, previousItem: existingItem });
		if (updatedItem) {
			// The listener may have moved the item
			this.pathToItem_.set(this.pathFromId(updatedItem.id), updatedItem);
			await this.linkTracker?.onItemUpdate(updatedItem);
			this.checkRep_();
		}
	}

	public async optimizeItemPath(item: FolderItem, listeners: ActionListeners) {
		if (!this.hasId(item.id)) return null;
		const path = this.pathFromId(item.id);
		if (!this.hasPath(dirname(path))) return null;

		const titleBasedPath = await this.getUniqueItemPathInParent(dirname(path), item, listeners, path);
		if (path !== titleBasedPath) {
			await this.move(path, titleBasedPath, listeners);
			return titleBasedPath;
		}
		return path;
	}

	// To better handle duplicate items/ids, observedPath should be used for remote items
	// that have an actual path and the item is known to be at that path. Omit for local items.
	public async processItem(observedPath: string|null, item: FolderItem, listeners: ActionListeners) {
		this.checkRep_();

		let result = item;
		if (this.hasId(item.id)) {
			const existingItem = this.getAtId(item.id);

			if (item.deleted_time) {
				await this.deleteItemAtId(item.id, listeners);
				this.checkRep_();
			} else {
				let canUpdate = true;

				const differentObservedPath = observedPath && observedPath !== this.pathFromId(item.id);
				const moved = existingItem.parent_id !== item.parent_id || differentObservedPath;
				if (moved) {
					debugLogger.debug('processItem/has been moved');

					const newParentId = item.parent_id;
					if (this.hasId(newParentId)) {
						// Use the observedPath to handle the case where a file was both moved
						// and renamed (and both changes need to be reflected).
						if (observedPath) {
							await this.move(this.pathFromId(item.id), observedPath, listeners);
						} else {
							await this.moveToParent(item.id, newParentId, listeners);
						}
						this.checkRep_();
					} else {
						debugLogger.debug('processItem/has been moved -> external folder', newParentId);

						// Moved to an external folder
						await this.deleteItemAtId(item.id, listeners);
						canUpdate = false;
						this.checkRep_();
					}
				}

				if (canUpdate) {
					const path = this.pathFromId(item.id);
					await this.updateAtPath(path, item, listeners);
					this.checkRep_();
				}
			}
		} else if (!item.deleted_time) {
			if (observedPath && !this.hasPath(observedPath)) {
				result = await this.addItemAt(observedPath, item, listeners);
			} else {
				const parentPath = this.pathFromId(item.parent_id);
				result = await this.addItemTo(parentPath, item, listeners);
			}

			this.checkRep_();
		}

		this.checkRep_();
		return result;
	}

	public items() {
		return this.pathToItem_.entries();
	}

	// For tests/debugging --verifies that pathToItem_ and idToPath_ are consistent.
	public checkRep_() {
		for (const [id, path] of this.idToPath_.entries()) {
			if (!this.pathToItem_.has(path)) {
				throw new Error(`Paths in idToPath_ must be in pathToItem_ (path: ${path}, id: ${id})`);
			}
			if (this.getAtPath(path).id !== id) throw new Error('ID Mismatch');
			if (normalize(path) !== path) throw new Error(`All paths should be normalized (path: ${path})`);
		}

		for (const [path, item] of this.pathToItem_.entries()) {
			if (!this.idToPath_.has(item.id)) {
				throw new Error(`Items in pathToItem_ must also be in idToPath_ (path ${path})`);
			}
			if (this.idToPath_.get(item.id) !== path) {
				throw new Error(`Path mismatch -- ${path} is marked as the path for ${item.id}, but so is ${this.idToPath_.get(item.id)}.`);
			}
			if (item.parent_id && !this.hasId(item.parent_id)) {
				throw new Error(`Missing item's parent (item: ${item.title}:${item.id}, parent_id: ${item.parent_id})`);
			}

			if (item.deleted_time) {
				throw new Error(`Deleted item (${item.title}:${item.id}) is present in the folder tree (path: ${path})`);
			}
		}
	}
}
