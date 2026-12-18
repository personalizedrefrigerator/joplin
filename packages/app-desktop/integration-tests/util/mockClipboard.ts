import { ElectronApplication, Locator } from '@playwright/test';
import { readFile } from 'fs-extra';
import { fromFilename } from '@joplin/lib/mime-utils';
import { expect } from './test';
import type { ClipboardSnapshot } from '../tools/takeClipboardSnapshot';

// Supported by Electron, but not included in TypeScript's types for the current "target"
declare const Uint8Array: {
	fromBase64(base64: string): Uint8Array<ArrayBuffer>;
};

type ImageData = {
	dataUri: string;
	path?: undefined;
} | {
	path: string;
	dataUri?: undefined;
};

export interface MockClipboardContent {
	text?: string;
	html?: string;
	image?: ImageData;
	otherFormats?: { [mime: string]: string };
}

interface ClipboardEntry {
	type: string;
	base64: string;
	// Only set for files in paste events
	fileName?: string;
}

interface ClipboardState {
	// Returned by Electron's clipboard API
	electron: ClipboardEntry[][];
	// Included in paste events. If null, paste events are based on the Electron clipboard data.
	browser: ClipboardEntry[]|null;
}

const textToBase64 = (text: string) => Buffer.from(text, 'utf-8').toString('base64');

const imageToEntry = async ({ path, dataUri }: ImageData): Promise<ClipboardEntry> => {
	if (path !== undefined) {
		return { type: fromFilename(path), base64: await readFile(path, 'base64') };
	}
	const match = dataUri.match(/^data:([^;,]+);base64,([\s\S]*)$/);
	if (!match) throw new Error('Unsupported image data URI');
	return { type: match[1], base64: match[2] };
};

const contentToState = async ({ text, html, image, otherFormats }: MockClipboardContent): Promise<ClipboardState> => {
	const entries: ClipboardEntry[] = [];
	if (image) entries.push(await imageToEntry(image));
	if (text !== undefined) entries.push({ type: 'text/plain', base64: textToBase64(text) });
	if (html !== undefined) entries.push({ type: 'text/html', base64: textToBase64(html) });
	for (const [type, data] of Object.entries(otherFormats ?? {})) {
		entries.push({ type, base64: textToBase64(data) });
	}
	return { electron: [entries], browser: null };
};

const snapshotToState = ({ browser, electron, payloads }: ClipboardSnapshot): ClipboardState => {
	const readPayload = (ref: number) => {
		const payload = payloads[ref];
		if (payload?.startsWith('base64:')) return payload.substring('base64:'.length);
		if (payload?.startsWith('text:')) return textToBase64(payload.substring('text:'.length));
		throw new Error(`Missing or invalid snapshot payload: ${ref}`);
	};

	return {
		electron: electron.map(item => item.map(entry => ({
			type: entry.type,
			// Include the types of omitted entries, to test that Joplin ignores them
			base64: 'ref' in entry ? readPayload(entry.ref) : '',
		}))),
		browser: browser.items.map(({ type, ref, file }) => ({
			type,
			base64: readPayload(file ? file.ref : ref),
			fileName: file?.name,
		})),
	};
};

// Replaces the main-process Electron clipboard API with an in-memory mock.
// Note: Clipboard events (e.g. from Ctrl+C) still use the system clipboard.
const mockClipboard = async (electronApp: ElectronApplication, content: MockClipboardContent|ClipboardSnapshot) => {
	const initialState = 'payloads' in content ? snapshotToState(content) : await contentToState(content);

	const stateHandle = await electronApp.evaluateHandle(({ clipboard, ClipboardItem }, { electron, browser }) => {
		const state = {
			items: electron
				// new ClipboardItem fails if there are no formats
				.filter(entries => entries.length > 0)
				.map(entries => new ClipboardItem(Object.fromEntries(
					entries.map(({ type, base64 }) => [type, new Blob([Buffer.from(base64, 'base64')], { type })]),
				))),
			browser,
		};

		clipboard.read = async () => [...state.items];
		clipboard.readText = async () => {
			const textItem = state.items.find(item => item.types.includes('text/plain'));
			if (!textItem) return '';
			return (await textItem.getType('text/plain')).text();
		};
		clipboard.writeText = (text) => clipboard.write([new ClipboardItem({ 'text/plain': text })]);
		clipboard.write = async (items) => {
			state.items = [...items];
			// The original browser data no longer matches the clipboard
			state.browser = null;
		};
		return state;
	}, initialState);

	const readPasteEntries = () => stateHandle.evaluate(async ({ items, browser }) => {
		if (browser) return browser;

		const entries: ClipboardEntry[] = [];
		for (const item of items) {
			for (const type of item.types) {
				if (type.startsWith('electron application/')) continue;
				const data = await item.getType(type);
				if (!(data instanceof Blob)) continue;

				const isFile = type === 'image/png' || type === 'image/jpeg';
				entries.push({
					type,
					base64: Buffer.from(await data.arrayBuffer()).toString('base64'),
					fileName: isFile ? `image.${type === 'image/png' ? 'png' : 'jpg'}` : undefined,
				});
			}
		}
		return entries;
	});

	return {
		expectClipboardToMatch: async (text: string) => {
			await expect.poll(async () => {
				return await electronApp.evaluate(({ clipboard }) => clipboard.readText());
			}).toBe(text);
		},
		sendPasteEvent: async (element: Locator) => {
			await element.evaluate((element, entries) => {
				const clipboardData = new DataTransfer();
				for (const { type, base64, fileName } of entries) {
					const bytes = Uint8Array.fromBase64(base64);
					if (fileName !== undefined) {
						clipboardData.items.add(new File([bytes], fileName, { type }));
					} else {
						clipboardData.setData(type, new TextDecoder().decode(bytes));
					}
				}
				element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
			}, await readPasteEntries());
		},
	};
};

export default mockClipboard;
