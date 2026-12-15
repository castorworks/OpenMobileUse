const { dirname } = require('node:path');

// Keep Electron launch and shortcut targets anchored to the application root.
module.exports = { desktopRoot: dirname(__dirname) };
