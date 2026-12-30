import ItemTree, { ActionListeners } from '../ItemTree';
import LinkTracker from '../LinkTracker';

type ResourceId = string;
type FileHash = string;
// Stores the hash of each resource's file in the mirrored directory, when last read or written.
export type ResourceFileHashes = Map<ResourceId, FileHash>;

// State shared between a FolderMirror and its event handlers.
interface MirrorContext {
	readonly baseFilePath: string;
	readonly localTree: ItemTree;
	readonly remoteTree: ItemTree;
	readonly remoteLinkTracker: LinkTracker;
	// `remotePath` is the location of the changed file. It can differ from the item's path in `localTree`.
	readonly modifyLocalFrom: (remotePath: string)=> ActionListeners;
	readonly modifyRemoteActions: ActionListeners;
	readonly resourceFileHashes: ResourceFileHashes;
}

export default MirrorContext;
