import { ModelType } from '../../BaseModel';
import { FolderEntity, NoteEntity, ResourceEntity } from '../database/types';

export type ResourceItem = ResourceEntity & {
	// For compatibility.
	parent_id?: string;
	deleted_time?: number;
};

type VirtualItem = { virtual?: boolean };

export type FolderItem = (FolderEntity | NoteEntity | ResourceItem) & VirtualItem;

export const isFolderItem = (item: FolderItem): item is FolderEntity & VirtualItem => item.type_ === ModelType.Folder;
export const isNoteItem = (item: FolderItem): item is NoteEntity & VirtualItem => item.type_ === ModelType.Note;
export const isResourceItem = (item: FolderItem): item is ResourceItem & VirtualItem => item.type_ === ModelType.Resource;
