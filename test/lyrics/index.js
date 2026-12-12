'use strict';
/**
 * `node --test test/lyrics/` on Node 21+ treats the folder as one module and
 * loads this file, so it loads every *.test.js beside it. (Each test file
 * also runs on its own: node --test test/lyrics/store.test.js)
 */

const fs = require('fs');
const path = require('path');

for (const name of fs.readdirSync(__dirname).filter((n) => n.endsWith('.test.js')).sort()) {
  require(path.join(__dirname, name));
}
