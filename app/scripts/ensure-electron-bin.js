// 仅在显式安装时运行。默认使用 Electron 的下载源，允许用户指定镜像。
for (const key of Object.keys(process.env)) {
  if (/^(?:ELECTRON_(?:SKIP_BINARY_DOWNLOAD|OVERRIDE_DIST_PATH|INSTALL_PLATFORM|INSTALL_ARCH)|(?:npm_config_)?electron_use_remote_checksums|npm_config_(?:platform|arch))$/i.test(key)) {
    delete process.env[key];
  }
}
require('../node_modules/electron/install.js');
