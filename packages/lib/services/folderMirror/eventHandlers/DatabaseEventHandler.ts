import { ModelType } from '../../../BaseModel';
import BaseItem from '../../../models/BaseItem';
import Note from '../../../models/Note';
import { NoteEntity } from '../../database/types';
import { itemDiffFields, resourcesDirId } from '../constants';
import { noOpActionListeners } from '../ItemTree';
import { LinkType } from '../LinkTracker';
import MirrorContext from './MirrorContext';
import { FolderItem, isNoteItem } from '../types';
import addNewLocalResource from '../utils/addNewLocalResource';
import debugLogger from '../utils/debugLogger';
import keysMatch from '../utils/keysMatch';
import withNormalizedBody from '../utils/withNormalizedBody';

// Applies changes made in Joplin to the mirrored directory.
export default class DatabaseEventHandler {
	public constructor(private context_: MirrorContext) {}

	// Only the item's current state matters, so this also handles deleted items.
	public async handle(id: string, parentId?: string) {
		if (!this.context_.localTree.hasId(id) && !this.context_.localTree.hasId(parentId)) {
			debugLogger.debug('skip item', id, 'not in export dir');
			return;
		}

		let item: FolderItem|null = await BaseItem.loadItemById(id);
		if (!item || item.deleted_time) {
			await this.removeItem_(id);
			return;
		}

		if (item.type_ === ModelType.Resource) {
			// Resources generally don't have a parent_id or deleted_time, so these need to be added.
			item = { parent_id: resourcesDirId, deleted_time: 0, ...item };
		} else if (isNoteItem(item)) {
			item = withNormalizedBody(item);
		} else if (item.type_ !== ModelType.Folder) {
			throw new Error('DatabaseEventHandler only supports notes, resources, and folders');
		}

		const isOutsideMirror = !this.context_.localTree.hasId(item.parent_id);
		if (isOutsideMirror) {
			await this.removeItem_(id);
			return;
		}

		debugLogger.debug('DatabaseEventHandler.handle', item.title, 'in', this.context_.localTree.pathFromId(item.parent_id));

		let localItem: FolderItem|null = null;
		if (this.context_.localTree.hasId(item.id)) {
			localItem = this.context_.localTree.getAtId(item.id);

			// Ensure that all links are database links so we can do a comparison
			if (isNoteItem(localItem)) {
				// Links were loaded from the file, so use its path if possible.
				const tree = this.context_.remoteTree.hasId(item.id) ? this.context_.remoteTree : this.context_.localTree;
				const path = tree.pathFromId(item.id);
				localItem = {
					...localItem,
					body: this.context_.remoteLinkTracker.convertLinkTypes(LinkType.IdLink, localItem.body, path),
				};
			}

			if (keysMatch(localItem, item, [...itemDiffFields, 'parent_id'])) {
				debugLogger.debug('DatabaseEventHandler.handle/skip', item.title, item.deleted_time);
				return;
			}
		}

		if (isNoteItem(item)) {
			const oldBody = (localItem as NoteEntity)?.body ?? '';
			const oldLinkedResources = await Note.linkedResourceIds(oldBody);

			const newLinkedResources = await Note.linkedResourceIds(item.body);

			// Handle just-attached resources.
			// TODO: Should this be done with LinkTracker?
			for (const resourceId of newLinkedResources) {
				if (!oldLinkedResources.includes(resourceId)) {
					debugLogger.debug('new resource id', resourceId);
					await addNewLocalResource(this.context_, resourceId, true);
				}
			}
		}

		await this.context_.localTree.processItem(null, item, noOpActionListeners);
		await this.context_.remoteTree.processItem(null, item, this.context_.modifyRemoteActions);

		await this.context_.localTree.optimizeItemPath(item, noOpActionListeners);
		await this.context_.remoteTree.optimizeItemPath(item, this.context_.modifyRemoteActions);
	}

	private async removeItem_(id: string) {
		debugLogger.debug('DatabaseEventHandler.removeItem_', id);

		// The trees can't be used without their root. The folder's contents are removed by their own events.
		const isMirroredFolder = this.context_.localTree.hasId(id) && this.context_.localTree.pathFromId(id) === '.';
		if (isMirroredFolder) return;

		// The item may have already been removed (e.g. with its parent folder)
		if (this.context_.localTree.hasId(id)) {
			await this.context_.localTree.deleteItemAtId(id, noOpActionListeners);
		}
		if (this.context_.remoteTree.hasId(id)) {
			await this.context_.remoteTree.deleteItemAtId(id, this.context_.modifyRemoteActions);
		}
	}
}
