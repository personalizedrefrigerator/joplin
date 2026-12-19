import { Second } from '@joplin/utils/time';

// Converts a field to the precision with which it's stored in a file, so that it can be compared.
const normalizeField = (key: string, value: unknown) => {
	switch (key) {
	case 'todo_completed':
		// The completion time isn't loaded from files
		return !!value;
	case 'todo_due':
	case 'user_created_time':
	case 'user_updated_time':
		// Files store dates without milliseconds
		return Math.floor(Number(value || 0) / Second);
	case 'latitude':
	case 'longitude':
	case 'altitude':
		return Number(value || 0);
	default:
		return value || '';
	}
};

// Unlike keysMatch, ignores differences that are caused by storing an item in a file.
const fieldsMatch = (item1: object, item2: object, keys: string[]) => {
	const fields1: Record<string, unknown> = { ...item1 };
	const fields2: Record<string, unknown> = { ...item2 };
	return keys.every(key => normalizeField(key, fields1[key]) === normalizeField(key, fields2[key]));
};

export default fieldsMatch;
