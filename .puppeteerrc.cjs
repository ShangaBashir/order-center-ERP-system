const { join } = require('path');

/**
 * Store Puppeteer's downloaded Chrome binary inside the project directory
 * so cloud platforms (Render, Railway, Coolify, VPS) preserve it between
 * build and runtime phases. When CHROME_EXECUTABLE_PATH is provided (e.g.
 * in Docker with system Chromium), PUPPETEER_SKIP_DOWNLOAD=true skips download.
 */
module.exports = {
  cacheDirectory: join(__dirname, '.cache', 'puppeteer')
};
