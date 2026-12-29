import Resource from '../../../models/Resource';
import { resourcesDirId, resourcesDirName } from '../constants';
import { noOpActionListeners } from '../ItemTree';
import MirrorContext from '../eventHandlers/MirrorContext';
import { ResourceItem } from '../types';
import debugLogger from './debugLogger';

const addNewLocalResource = async ({ localTree, remoteTree, modifyRemoteActions }: MirrorContext, id: string, addToRemote: boolean) => {
	if (localTree.hasId(id)) {
		debugLogger.debug('Not adding resource with id', id, 'because already present.');
		return null;
	}

	const resourceFields = ['id', 'title', 'updated_time', 'blob_updated_time', 'mime', 'filename', 'file_extension'];
	const resource: ResourceItem = { ...await Resource.load(id, { fields: resourceFields }) };
	resource.parent_id = resourcesDirId;
	resource.deleted_time = 0;
	await localTree.addItemTo(resourcesDirName, resource, noOpActionListeners);
	if (addToRemote) {
		await remoteTree.addItemTo(resourcesDirName, resource, modifyRemoteActions);
	}
	debugLogger.debug('Added resource', id, 'to', resourcesDirName);
	return resource;
};

export default addNewLocalResource;
