import { ModelType } from '../../../BaseModel';
import Folder, { FolderEntityWithChildren } from '../../../models/Folder';
import Note from '../../../models/Note';
import NoteResource from '../../../models/NoteResource';
import Resource from '../../../models/Resource';
import { ResourceEntity } from '../../database/types';
import { resourcesDirItem, resourcesDirName } from '../constants';
import { noOpActionListeners } from '../ItemTree';
import addNewLocalResource from '../utils/addNewLocalResource';
import debugLogger from '../utils/debugLogger';
import fillRemoteTree from '../utils/fillRemoteTree';
import mergeTrees from '../utils/mergeTrees';
import withIdLinks from '../utils/withIdLinks';
import withNormalizedBody from '../utils/withNormalizedBody';
import MirrorContext from './MirrorContext';

interface FullSyncOptions {
	baseFolderId: string;
	createUuid: ()=> string;
}

// Compares all items in Joplin with the mirrored directory, then applies changes in both directions.
export default class FullSyncHandler {
	public constructor(private context_: MirrorContext, private options_: FullSyncOptions) {}

	public async handle() {
		debugLogger.debug('starting full sync');
		debugLogger.group();

		const folders = await this.loadFolders_();

		this.context_.localTree.resetData();
		this.context_.remoteTree.resetData();

		await this.buildLocalTree_(folders);
		debugLogger.debug('built local tree. Building remote:');

		await this.buildRemoteTree_();
		await this.addUnusedResourcesToLocalTree_();
		await this.mergeTrees_();

		debugLogger.groupEnd();
	}

	private async loadFolders_() {
		const folderFields = ['id', 'icon', 'title', 'parent_id', 'updated_time', 'deleted_time'];
		const isAllNotes = this.options_.baseFolderId === '';

		const childrenFolders =
			isAllNotes ? await Folder.all({ fields: folderFields }) : await Folder.allChildrenFolders(this.options_.baseFolderId, { fields: folderFields });
		return await Folder.allAsTree(childrenFolders, { toplevelId: this.options_.baseFolderId });
	}

	private async buildLocalTree_(folders: FolderEntityWithChildren[]) {
		await this.context_.localTree.addItemAt(resourcesDirName, resourcesDirItem, noOpActionListeners);
		await this.addFolderContentToLocalTree_('', this.options_.baseFolderId, folders);
	}

	private async addFolderContentToLocalTree_(basePath: string, parentId: string, folders: FolderEntityWithChildren[]) {
		for (const folder of folders) {
			if (folder.deleted_time) continue;

			await this.context_.localTree.addItemTo(basePath, folder, noOpActionListeners);
			const folderPath = this.context_.localTree.pathFromId(folder.id);
			await this.addFolderContentToLocalTree_(folderPath, folder.id, folder.children || []);
		}

		const noteFields = ['id', 'title', 'body', 'is_todo', 'todo_due', 'todo_completed', 'parent_id', 'updated_time', 'deleted_time'];
		const childNotes = await Note.allByParentId(parentId, { fields: noteFields });

		for (const note of childNotes) {
			if (note.deleted_time) continue;

			// Add resources first, so that their links get processed first.
			const linkedItems = await Note.linkedItems(note.body ?? '');
			const linkedResources: ResourceEntity[] = linkedItems.filter(item => item.type_ === ModelType.Resource);

			// Sort the linked resources for consistency when testing (default sorting may involve
			// ID ordering).
			linkedResources.sort((a, b) => {
				const createdTimeDiff = a.created_time - b.created_time;
				if (createdTimeDiff !== 0) return createdTimeDiff;
				const updatedTimeDiff = a.updated_time - b.updated_time;
				if (updatedTimeDiff !== 0) return updatedTimeDiff;
				return 0;
			});

			for (const resource of linkedResources) {
				await addNewLocalResource(this.context_, resource.id, false);
			}

			if (!note.deleted_time) {
				await this.context_.localTree.addItemTo(basePath, withNormalizedBody(note), noOpActionListeners);
			}
		}
	}

	private async buildRemoteTree_() {
		debugLogger.group();
		const generatedIds: string[] = [];
		await fillRemoteTree(this.context_.baseFilePath, this.context_.remoteTree, {
			onAdd: async ({ item }) => {
				// Items need IDs to be added to the remoteTree.
				if (!item.id) {
					debugLogger.debug('Item missing ID.');

					if (this.context_.localTree.hasPath(this.context_.baseFilePath)) {
						item = { ...item, id: this.context_.localTree.idAtPath(this.context_.baseFilePath) };
					} else {
						item = { ...item, id: this.options_.createUuid() };
						generatedIds.push(item.id);
						debugLogger.debug('Creating a new ID,', item.id);
					}
				}

				return item;
			},
		});
		debugLogger.groupEnd();

		for (const id of generatedIds) {
			const path = this.context_.remoteTree.pathFromId(id);
			const item = this.context_.remoteTree.getAtId(id);
			await this.context_.remoteTree.updateAtPath(path, item, this.context_.modifyRemoteActions);
		}
		debugLogger.debug('built remote tree', generatedIds.length, 'new IDs');
	}

	// mergeTrees removes files from disk if their item exists, but isn't in the local tree. Resources that were added to the
	// mirrored directory, but aren't linked to by a note, must not be removed.
	private async addUnusedResourcesToLocalTree_() {
		for (const [, { id, type_ }] of this.context_.remoteTree.items()) {
			if (type_ !== ModelType.Resource || this.context_.localTree.hasId(id)) continue;

			// Mirrored notes can be ignored: The local tree already includes the resources that they use.
			const noteIds = await NoteResource.associatedNoteIds(id);
			const usedOutsideMirror = noteIds.some(noteId => !this.context_.localTree.hasId(noteId));
			if (!usedOutsideMirror && await Resource.load(id, { fields: ['id'] })) {
				await addNewLocalResource(this.context_, id, false);
			}
		}
	}

	private async mergeTrees_() {
		const { localTree, remoteTree, modifyLocalFrom, modifyRemoteActions, remoteLinkTracker } = this.context_;
		await mergeTrees(
			localTree, remoteTree, modifyLocalFrom, modifyRemoteActions,
			(path, item) => withIdLinks(remoteLinkTracker, path, item),
		);
	}
}
