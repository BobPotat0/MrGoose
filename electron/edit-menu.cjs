// The right-click menu for text in every MrGoose window: Undo, Cut, Copy, Paste and Select all. Electron shows no menu
// by itself. A page that handles its own right-click keeps its own menu, because Electron sends no context-menu event
// for it. It edits text only: nothing here sends or launches.

/** The menu for what was clicked, or [] when there is nothing to do there. `flags` says what the page allows right now. */
function editMenu(contents, { isEditable, selectionText, editFlags: flags }) {
  const item = (label, accelerator, enabled, click) => ({ label, accelerator, registerAccelerator: false, enabled, click });
  if (isEditable) return [
    item('Undo', 'CmdOrCtrl+Z', flags.canUndo, () => contents.undo()),
    { type: 'separator' },
    item('Cut', 'CmdOrCtrl+X', flags.canCut, () => contents.cut()),
    item('Copy', 'CmdOrCtrl+C', flags.canCopy, () => contents.copy()),
    item('Paste', 'CmdOrCtrl+V', flags.canPaste, () => contents.paste()),
    { type: 'separator' },
    item('Select all', 'CmdOrCtrl+A', flags.canSelectAll, () => contents.selectAll()),
  ];
  return selectionText.trim() ? [item('Copy', 'CmdOrCtrl+C', flags.canCopy, () => contents.copy())] : [];
}

function installEditMenu({ app, BrowserWindow, Menu }) {
  app.on('web-contents-created', (_created, contents) => {
    contents.on('context-menu', (_event, params) => {
      const template = editMenu(contents, params);
      if (!template.length) return;
      // A view inside a window is not a window itself: its menu belongs to the window in front.
      const window = BrowserWindow.fromWebContents(contents) || BrowserWindow.getFocusedWindow();
      Menu.buildFromTemplate(template).popup(window ? { window } : {});
    });
  });
}
module.exports = { installEditMenu };
