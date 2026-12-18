import { test, expect } from './util/test';
import MainScreen from './models/MainScreen';
import mockClipboard from './util/mockClipboard';
import loadClipboardSnapshot from './util/loadClipboardSnapshot';
import mockContextMenu from './util/mockContextMenu';
import setFilePickerResponse from './util/setFilePickerResponse';
import { join } from 'path';
import takeClipboardSnapshot from './tools/takeClipboardSnapshot';

const testImagePath = join(__dirname, 'resources', 'test.png');
const imageMarkdown = /^\s*!\[[^\]]*\]\(:\/[a-z0-9]{32}\)\s*$/;

test.describe('clipboard', () => {
	// Creating a new snapshot for use with loadClipboardSnapshot: Temporarily set this to a snapshot
	// name (e.g. 'table from Excel'), then run the test below.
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
				'Snapshot written successfully. Please disable this test before committing.',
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

	test('should paste text and an image from Microsoft Word into the Rich Text Editor', async ({ mainWindow, electronApp }) => {
		const mainScreen = await new MainScreen(mainWindow).setup();
		const noteEditor = await mainScreen.createNewNote('Word');
		const richTextEditor = await noteEditor.showRichTextEditor();

		const clipboard = await mockClipboard(electronApp, await loadClipboardSnapshot('text-and-image-from-Microsoft-Word.json'));
		await richTextEditor.focusContent();
		await clipboard.sendPasteEvent(richTextEditor.body);

		// Wait for paste
		await expect(richTextEditor.body.locator('h1')).toHaveText('Test');

		await noteEditor.showMarkdownEditor();
		const normalize = (text: string) => {
			return text
				.replace(/:\/[a-z0-9]{32}/g, ':/id')
				// Word adds multiple nonbreaking spaces after list item numbers
				.replace(/[^\S\n]+/g, ' ')
				// CodeMirror's innerText includes two line breaks for each blank line
				.replace(/\n{2,}/g, '\n\n');
		};
		await noteEditor.expectToHaveText([
			'# Test',
			'',
			'This *is* a **test!**',
			'',
			'*1.* *This*',
			'',
			'2. Is',
			'',
			'3. A',
			'',
			'4. List',
			'',
			'<img width="261" height="134" src=":/id" alt="test image (the word test)" v:shapes="Picture_x0020_1" class="jop-noMdConv">',
		].join('\n'), normalize);
	});

	for (const editorName of ['Markdown', 'Rich Text'] as const) {
		test(`should paste an image from Microsoft Word as a single resource (${editorName} Editor)`, async ({ mainWindow, electronApp }) => {
			const mainScreen = await new MainScreen(mainWindow).setup();
			const noteEditor = await mainScreen.createNewNote('Word image');
			await noteEditor.disableInlineRendering(electronApp);

			const clipboard = await mockClipboard(electronApp, await loadClipboardSnapshot('image-from-microsoft-word.json'));
			if (editorName === 'Markdown') {
				const markdownEditor = await noteEditor.showMarkdownEditor();
				await markdownEditor.focusContent();
				await clipboard.sendPasteEvent(markdownEditor.content);
			} else {
				const richTextEditor = await noteEditor.showRichTextEditor();
				await richTextEditor.focusContent();
				await clipboard.sendPasteEvent(richTextEditor.body);
				await expect(richTextEditor.body.locator('img')).toHaveCount(1);
				await noteEditor.showMarkdownEditor();
			}

			await noteEditor.expectToHaveText(imageMarkdown);
		});
	}

	test('should paste text copied from Joplin after copying from another app', async ({ mainWindow, electronApp }) => {
		const mainScreen = await new MainScreen(mainWindow).setup();
		const noteEditor = await mainScreen.createNewNote('Copied title');
		const richTextEditor = await noteEditor.showRichTextEditor();

		const clipboard = await mockClipboard(electronApp, await loadClipboardSnapshot('text-and-image-from-Microsoft-Word.json'));
		const contextMenu = await mockContextMenu(electronApp);
		await noteEditor.noteTitleInput.selectText();
		await noteEditor.noteTitleInput.click({ button: 'right', position: { x: 5, y: 5 } });
		await contextMenu.clickItem({ id: 'copy' });
		await clipboard.expectClipboardToMatch('Copied title');

		await richTextEditor.focusContent();
		await clipboard.sendPasteEvent(richTextEditor.body);
		await expect(richTextEditor.body).toHaveText('Copied title');
	});
});
