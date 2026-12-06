const fs = require('node:fs');
const path = require('node:path');

exports.default = async function afterPack(context) {
  const desktopDir = path.resolve(__dirname, '..');
  const srcNodeModules = path.join(desktopDir, '.stage-server', 'node_modules');
  const dstNodeModules = path.join(context.appOutDir, 'resources', 'server', 'node_modules');
  if (!fs.existsSync(srcNodeModules)) {
    throw new Error(`Missing staged production node_modules: ${srcNodeModules}`);
  }
  console.log(`Copying production server node_modules to ${dstNodeModules}...`);
  fs.cpSync(srcNodeModules, dstNodeModules, { recursive: true, force: true });
};
