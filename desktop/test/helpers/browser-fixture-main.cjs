const fs = require('node:fs/promises');
const { shell } = require('electron');

shell.openExternal = async url => {
  if (new URL(url).hostname !== '127.0.0.1') throw new Error('The fixture browser accepts only the local preview origin.');
  const response = await fetch(url);
  await fs.appendFile(process.env.OMP_DESKTOP_TEST_BROWSER_CAPTURE,
    JSON.stringify({ url, status: response.status, body: await response.text() }) + '\n');
};

require('../../main.cjs');
