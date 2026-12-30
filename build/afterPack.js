'use strict';
/* Trim installer size so the exe stays under GitHub API upload limits:
   drop the bundled Chromium license HTML (LICENSE.electron.txt remains)
   and the SwiftShader Vulkan fallback (Chromium falls back to GL). */
const fs = require('node:fs');
const path = require('node:path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  for (const name of ['LICENSES.chromium.html', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json']) {
    try { fs.unlinkSync(path.join(context.appOutDir, name)); } catch { /* already absent */ }
  }
};
