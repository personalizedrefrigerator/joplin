// `path` should be relative to the mirrored directory, since the directory itself can be in a hidden folder.
const isHiddenPath = (path: string) => {
	return path.split(/[\\/]/).some(name => name.startsWith('.'));
};

export default isHiddenPath;
