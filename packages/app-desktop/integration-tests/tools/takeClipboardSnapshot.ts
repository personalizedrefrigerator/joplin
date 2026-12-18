import { expect } from '../util/test';
import { ElectronApplication, Page } from '@playwright/test';
import { mkdir, pathExists, writeFile } from 'fs-extra';
import { dirname, join } from 'path';

// Supported by Electron, but not included in TypeScript's types for the current "target"
declare const Uint8Array: {
	new (buffer: ArrayBuffer): { toBase64(): string };
};

type Options = {
	snapshotName: string;
	mainWindow: Page;
	electronApp: ElectronApplication;
};

interface RawSerializedFile {
	type: string;
	name: string;
	data: string;
}

interface SerializedFileRef {
	type: string;
	name: string;
	ref: number;
}

interface RawBrowserClipboardSnapshot {
	dropEffect: string;
	files: RawSerializedFile[];
	items: {
		type: string;
		kind: string;
		text?: string;
		file?: RawSerializedFile;
	}[];
}

interface RawElectronClipboardSnapshotItem {
	type: string;
	// Undefined if omitted from the snapshot
	data?: string;
}

interface BrowserClipboardSnapshot {
	dropEffect: string;
	files: SerializedFileRef[];
	items: {
		type: string;
		kind: string;
		// Set for items with kind: 'string'
		ref?: number;
		// Set for items with kind: 'file'
		file?: SerializedFileRef;
	}[];
}

type ElectronClipboardSnapshotItem = {
	type: string;
	ref: number;
} | { type: string; omitted: true };

type Payload = `text:${string}`|`base64:${string}`;

export interface ClipboardSnapshot {
	label: string;
	versions: { electron: string; os: string };
	browser: BrowserClipboardSnapshot;
	electron: ElectronClipboardSnapshotItem[][];
	// Each `ref` is an index in this array
	payloads: Payload[];
}

// Office includes paths to temporary files (and thus the current username) in copied HTML
const anonymizeFileUrls = (text: string) => {
	return text.replace(/(file:\/\/\/(?:[a-z]:\/)?(?:Users|home)\/)[^/"']+/gi, '$1username');
};

const saveClipboardSnapshot = async (name: string, snapshot: ClipboardSnapshot) => {
	const snapshotDirectory = join(dirname(__dirname), 'resources', 'clipboard-snapshots');
	if (!await pathExists(snapshotDirectory)) {
		await mkdir(snapshotDirectory);
	}

	const fileName = `${name.replace(/[^a-z0-9_]/ig, '-')}.json`;
	const snapshotFile = join(snapshotDirectory, fileName);

	if (await pathExists(snapshotFile)) {
		throw new Error(`Snapshot already exists at ${snapshotFile}. Refusing to overwrite.`);
	}
	await writeFile(
		snapshotFile, JSON.stringify(snapshot, undefined, '\t'),
	);
};

// Reads the clipboard data that the browser provides to paste events
const readBrowserClipboard = async (mainWindow: Page): Promise<RawBrowserClipboardSnapshot> => {
	await mainWindow.evaluate(() => {
		const input = document.createElement('textarea');
		input.style.zIndex = '99';
		input.style.position = 'absolute';
		input.style.top = '0';
		input.style.left = '0';
		input.id = 'copy-paste-test-input';
		document.body.appendChild(input);

		input.addEventListener('paste', async event => {
			event.preventDefault();

			const serializeFile = async (f: File|null): Promise<RawSerializedFile> => (f ? {
				type: f.type,
				name: f.name,
				data: new Uint8Array(await f.arrayBuffer()).toBase64(),
			} : null);

			const serializeDataTransferItem = async (item: DataTransferItem) => {
				const filePromise = item.kind === 'file'
					? serializeFile(item.getAsFile())
					: undefined;
				let textPromise = undefined;
				if (item.kind === 'string') {
					textPromise = new Promise<string>(resolve => {
						item.getAsString(resolve);
					});
				}

				return {
					type: item.type,
					kind: item.kind,

					// item.type/item.kind go away if not accessed synchronously
					text: await textPromise,
					file: await filePromise,
				};
			};

			// Access needs to start synchronously (otherwise the DataTransferItem serialization
			// fails), so don't await files/items here:
			const filesPromise = Promise.all(
				[...event.clipboardData.files].map(serializeFile),
			);
			const itemsPromise = Promise.all(
				[...event.clipboardData.items].map(serializeDataTransferItem),
			);

			input.value = JSON.stringify({
				dropEffect: event.clipboardData.dropEffect,
				files: await filesPromise,
				items: await itemsPromise,
			});
		});
	});

	const input = mainWindow.locator('#copy-paste-test-input');
	await input.press('ControlOrMeta+v');
	await expect(input).toHaveValue(/^\{/); // should be filled
	return JSON.parse(await input.inputValue());
};

// Reads the clipboard data that Electron's clipboard API provides to the main process
const readElectronClipboard = (electronApp: ElectronApplication) => {
	return electronApp.evaluate(async ({ clipboard }) => {
		const result: RawElectronClipboardSnapshotItem[][] = [];
		for (const item of await clipboard.read()) {
			const resultItem: RawElectronClipboardSnapshotItem[] = [];
			for (const type of item.types) {
				// `electron application/` items can include private data unrelated to the main
				// clipboard content:
				if (type.startsWith('electron application/')) {
					resultItem.push({ type });
					continue;
				}
				const data = await item.getType(type);
				if (!(data instanceof Blob)) continue;

				resultItem.push({
					type,
					data: new Uint8Array(await data.arrayBuffer()).toBase64(),
				});
			}

			result.push(resultItem);
		}
		return result;
	});
};

// Stores identical clipboard data only once
const createPayloadStore = () => {
	const payloads: Payload[] = [];

	const payloadToRef = (payload: Payload) => {
		const existingIndex = payloads.indexOf(payload);
		if (existingIndex !== -1) return existingIndex;
		return payloads.push(payload) - 1;
	};
	const textToRef = (text: string) => payloadToRef(`text:${anonymizeFileUrls(text)}`);
	const base64ToRef = (type: string, data: string) => {
		if (type.startsWith('text/')) {
			return textToRef(Buffer.from(data, 'base64').toString('utf-8'));
		}
		return payloadToRef(`base64:${data}`);
	};
	const fileToRef = ({ type, name, data }: RawSerializedFile) => (
		{ type, name, ref: base64ToRef(type, data) }
	);

	return { payloads, textToRef, base64ToRef, fileToRef };
};

const takeClipboardSnapshot = async ({ mainWindow, electronApp, snapshotName }: Options) => {
	const rawBrowserData = await readBrowserClipboard(mainWindow);
	const rawElectronData = await readElectronClipboard(electronApp);

	const { payloads, textToRef, base64ToRef, fileToRef } = createPayloadStore();

	const electronData = rawElectronData.map(item => {
		return item.map(({ type, data }): ElectronClipboardSnapshotItem => {
			if (data === undefined) return { type, omitted: true };
			return { type, ref: base64ToRef(type, data) };
		});
	});
	const browserData: BrowserClipboardSnapshot = {
		dropEffect: rawBrowserData.dropEffect,
		files: rawBrowserData.files.map(fileToRef),
		items: rawBrowserData.items.map(({ type, kind, text, file }) => ({
			type,
			kind,
			ref: text !== undefined ? textToRef(text) : undefined,
			file: file ? fileToRef(file) : undefined,
		})),
	};

	await saveClipboardSnapshot(snapshotName, {
		label: `${snapshotName} (${new Date().getFullYear()}-${new Date().getMonth() + 1})`,
		versions: await electronApp.evaluate(() => ({
			electron: process.versions.electron,
			os: process.platform,
		})),
		browser: browserData,
		electron: electronData,
		payloads,
	});
};

export default takeClipboardSnapshot;
