import LinkTracker, { LinkType } from '../LinkTracker';
import { FolderItem, isNoteItem } from '../types';

const withIdLinks = (linkTracker: LinkTracker, path: string, item: FolderItem): FolderItem => {
	if (!isNoteItem(item)) return item;
	return { ...item, body: linkTracker.convertLinkTypes(LinkType.IdLink, item.body ?? '', path) };
};

export default withIdLinks;
