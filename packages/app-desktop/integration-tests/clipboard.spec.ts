import { test, expect } from './util/test';
import MainScreen from './models/MainScreen';
import mockClipboard from './util/mockClipboard';
import mockContextMenu from './util/mockContextMenu';
import setFilePickerResponse from './util/setFilePickerResponse';
import { join } from 'path';
import takeClipboardSnapshot from './tools/takeClipboardSnapshot';

const testImagePath = join(__dirname, 'resources', 'test.png');

test.describe('clipboard', () => {
	const snapshotName = '';
	if (snapshotName) {
		test('tools: take a clipboard snapshot', async ({ mainWindow, electronApp }) => {
			if (process.env.CI) {
				throw new Error('Refusing to run in CI. Was this test accidentally committed?');
			}

			await takeClipboardSnapshot({
				mainWindow,
				electronApp,
				snapshotName,
			});
			throw new Error(
				'Snapshot written successfully. Be sure to check the output for file URLs that need to be anonymized. (Don\'t commit with this test enabled!)',
			);
		});
	}

	test('should support cut, copy and paste from the context menu of text inputs', async ({ mainWindow, electronApp }) => {
		const mainScreen = await new MainScreen(mainWindow).setup();
		await mainScreen.createNewNote('Test note');
		const { expectClipboardToMatch } = await mockClipboard(electronApp, { text: 'Initial' });
		const contextMenu = await mockContextMenu(electronApp);

		const titleInput = mainScreen.noteEditor.noteTitleInput;
		const rightClickTitle = () => titleInput.click({ button: 'right', position: { x: 5, y: 5 } });

		await titleInput.selectText();
		await rightClickTitle();
		await contextMenu.clickItem({ id: 'copy' });
		await expectClipboardToMatch('Test note');

		await mockClipboard(electronApp, { text: 'Initial' });
		await rightClickTitle();
		await contextMenu.clickItem({ id: 'cut' });
		await expectClipboardToMatch('Test note');
		await expect(titleInput).toHaveValue('');

		await rightClickTitle();
		await contextMenu.clickItem({ id: 'paste' });
		await expect(titleInput).toHaveValue('Test note');
	});

	test('should support copying an image from the context menu, then pasting it', async ({ mainWindow, electronApp }) => {
		const mainScreen = await new MainScreen(mainWindow).setup();
		await mainScreen.createNewNote('Original image');
		const noteEditor = mainScreen.noteEditor;
		await noteEditor.showMarkdownEditor();
		await setFilePickerResponse(electronApp, [testImagePath]);
		await noteEditor.attachFileButton.click();
		const imageMarkdown = /^\s*!\[[^\]]*\]\(:\/[a-z0-9]{32}\)\s*$/;
		await noteEditor.expectToHaveText(imageMarkdown);

		await mockClipboard(electronApp, {});
		const contextMenu = await mockContextMenu(electronApp);
		const richTextEditor = await noteEditor.showRichTextEditor();
		await richTextEditor.body.locator('img').click({ button: 'right' });
		await contextMenu.clickItem({ label: 'Copy image' });

		await mainScreen.createNewNote('Pasted image');
		const markdownEditor = await noteEditor.showMarkdownEditor();
		await markdownEditor.focusContent();
		await mainScreen.goToAnything.runCommand(electronApp, 'textPaste');
		await noteEditor.expectToHaveText(imageMarkdown);
	});
});
