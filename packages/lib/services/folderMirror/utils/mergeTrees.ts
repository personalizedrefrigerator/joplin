import { basename, dirname, join } from 'path/posix';
import { itemDiffFields } from '../constants';
import fieldsMatch from './fieldsMatch';
import debugLogger from './debugLogger';
import { FolderItem } from '../types';
import ItemTree, { ActionListeners, noOpActionListeners } from '../ItemTree';
import { ModelType } from '../../../BaseModel';
import BaseItem from '../../../models/BaseItem';
import MirrorContext from '../eventHandlers/MirrorContext';

type WithIdLinks = (path: string, item: FolderItem)=> FolderItem;
type ModifyLocalFrom = MirrorContext['modifyLocalFrom'];

const mergeTrees = async (
	localTree: ItemTree, remoteTree: ItemTree, modifyLocalFrom: ModifyLocalFrom, modifyRemote: ActionListeners, withIdLinks: WithIdLinks,
) => {
	const handledIds = new Set<string>();
	for (const [localPath, localItem] of localTree.items()) {
		if (handledIds.has(localItem.id)) continue;

		const id = localItem.id;
		// Use IDs to find parent folders: Folders with the same title can have different paths in each tree.
		const localParentId = localTree.idAtPath(dirname(localPath));

		if (remoteTree.hasId(id)) {
			const remoteItem = remoteTree.getAtId(id);
			const remotePath = remoteTree.pathFromId(id);

			// TODO: Detect unchanged resources. This requires checking whether the resource's file has changed.
			const isResource = localItem.type_ === ModelType.Resource;
			if (isResource || !fieldsMatch(localItem, withIdLinks(remotePath, remoteItem), itemDiffFields)) {
				if (localItem.updated_time > remoteItem.updated_time) {
					await remoteTree.updateAtPath(remotePath, localItem, modifyRemote);
				} else {
					await localTree.updateAtPath(localPath, remoteItem, modifyLocalFrom(remotePath));
				}
			}

			const remoteParentId = remoteTree.idAtPath(dirname(remotePath));
			const isLocalNewer = localItem.updated_time >= remoteItem.updated_time;
			if (localParentId !== remoteParentId) {
				if (isLocalNewer) {
					debugLogger.debug('moveRemote', remotePath, '-> parent', localParentId);
					await remoteTree.moveToParent(id, localParentId, modifyRemote);
				} else {
					debugLogger.debug('moveLocal', localPath, '-> parent', remoteParentId);
					await localTree.moveToParent(id, remoteParentId, modifyLocalFrom(remotePath));
				}
			} else if (localItem.type_ === ModelType.Folder && basename(remotePath) !== basename(localPath)) {
				if (isLocalNewer) {
					await remoteTree.optimizeItemPath(remoteTree.getAtId(id), modifyRemote);
				} else {
					const newLocalPath = join(dirname(localPath), basename(remotePath));
					if (!localTree.hasPath(newLocalPath)) {
						await localTree.move(localPath, newLocalPath, modifyLocalFrom(remotePath));
					}
				}
			}

			if (localItem.deleted_time && remoteItem) {
				await remoteTree.deleteAtPath(remotePath, modifyRemote);
				await localTree.deleteAtPath(localPath, noOpActionListeners);
			}
		} else if (!localItem.deleted_time) {
			debugLogger.debug('Add local item to remote:', localPath);
			// Add to the parent -- handles the case where an item with localPath already
			// exists in the remote.
			await remoteTree.addItemTo(remoteTree.pathFromId(localParentId), localItem, modifyRemote);
		}

		handledIds.add(localItem.id);
	}

	for (const [path, remoteItem] of remoteTree.items()) {
		if (handledIds.has(remoteItem.id)) continue;

		debugLogger.debug('found unhandled remote ID', remoteItem.id, `(title: ${remoteItem.title} at ${path})`);
		debugLogger.group();

		const itemExists = !!await BaseItem.loadItemById(remoteItem.id);
		const inLocalTree = localTree.hasId(remoteItem.id);
		debugLogger.debug('Exists', itemExists, 'inLocal', inLocalTree);

		if (itemExists && !inLocalTree) {
			// If the note does exist, but isn't in the local tree, it was moved out of the
			// mirrored folder.
			await remoteTree.deleteAtPath(path, modifyRemote);
		} else if (!inLocalTree) {
			// Don't pass `path` since we're updating the local tree: Folders with the same
			// title can have different paths in each tree, so it may be in a different folder in localTree.
			await localTree.processItem(null, remoteItem, modifyLocalFrom(path));
		} else {
			localTree.checkRep_();
			remoteTree.checkRep_();
			throw new Error('Item is in local tree but was not processed by the first pass. Was the item added during the sync (while also matching the ID in the remote folder)?');
		}

		debugLogger.groupEnd();
	}
};

export default mergeTrees;
