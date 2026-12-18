import { expect } from '../util/test';
import { ElectronApplication, Page } from '@playwright/test';
import { mkdir, pathExists, writeFile } from 'fs-extra';
import { dirname, join } from 'path';

type Options = {
	snapshotName: string;
	mainWindow: Page;
	electronApp: ElectronApplication;
};

interface ExtendedUint8Array extends Uint8Array {
	// Supported by Electron, but not yet in TypeScript's declared types
	toBase64(): string;
}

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

interface BrowserClipboardSnapshot<SerializedFile = SerializedFileRef> {
	dropEffect: string;
	files: SerializedFile[];
	items: {
		type: string;
		kind: string;
		text: string|undefined;
		file: SerializedFile|undefined;
	}[];
}

type ElectronClipboardSnapshotItem = {
	type: string;
	ref: number;
} | { type: string; omitted: true };

export interface ClipboardSnapshot {
	label: string;
	versions: { electron: string; os: string };
	browser: BrowserClipboardSnapshot;
	electron: ElectronClipboardSnapshotItem[][];
	files: string[];
}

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

const takeClipboardSnapshot = async ({ mainWindow, electronApp, snapshotName }: Options) => {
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
				data: (await f.bytes() as ExtendedUint8Array).toBase64(),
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

	const rawElectronData = await electronApp.evaluate(async ({ clipboard }) => {
		const items = await clipboard.read();
		const result = [];
		for (const item of items) {
			const resultItem = [];
			for (const type of item.types) {
				if (type.startsWith('electron application/')) {
					// `electron application/` items can include private data unrelated to the main
					// clipboard content:
					resultItem.push({
						type,
						omitted: true as const,
						data: undefined as string|undefined,
					});
					continue;
				}
				const data = await item.getType(type);
				if (!(data instanceof Blob)) continue;

				const bytes = await data.bytes();
				resultItem.push({
					type,
					data: (bytes as ExtendedUint8Array).toBase64(),
				});
			}

			result.push(resultItem);
		}
		return result;
	});
	const electronData = [];
	const files: string[] = [];

	const fileToRef = <T extends { data: string; type: string }> (file: T) => {
		let data = file.data;
		if (file.type.startsWith('text/')) {
			data = `text:${Buffer.from(data, 'base64').toString('utf-8')}`;
		} else {
			data = `base64:${data}`;
		}

		let ref = files.indexOf(data);
		if (ref === -1) {
			ref = files.length;
			files.push(data);
		}
		const result = {
			...file,
			ref,
		};
		delete result.data;
		return result;
	};
	for (const entry of rawElectronData) {
		const items = [];
		for (const item of entry) {
			if (item.omitted) {
				items.push({ type: item.type, omitted: true as const });
			} else {
				items.push(fileToRef(item));
			}
		}
		electronData.push(items);
	}

	await expect(input).toHaveValue(/^\{/); // should be filled
	const rawBrowserData: BrowserClipboardSnapshot<RawSerializedFile> = JSON.parse(await input.inputValue());
	const browserData: BrowserClipboardSnapshot = {
		dropEffect: rawBrowserData.dropEffect,
		files: [],
		items: [],
	};
	for (const file of rawBrowserData.files) {
		browserData.files.push(fileToRef(file));
	}
	for (const item of rawBrowserData.items) {
		browserData.items.push({
			...item,
			file: item.file ? fileToRef(item.file) : undefined,
		});
	}

	await saveClipboardSnapshot(snapshotName, {
		label: `${snapshotName} (${new Date().getFullYear()}-${new Date().getMonth() + 1})`,
		versions: await electronApp.evaluate(() => ({
			electron: process.versions.electron,
			os: process.platform,
		})),
		browser: browserData,
		electron: electronData,
		files,
	});
};

export default takeClipboardSnapshot;
