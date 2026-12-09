const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const vendor = path.join(root, 'vendor');

function copyPackageFile(packagePath, sourcePath, destinationPath) {
    const source = path.join(root, 'node_modules', packagePath, sourcePath);
    if (!fs.existsSync(source)) {
        throw new Error(`Missing offline asset source: ${source}`);
    }
    const destination = path.join(vendor, destinationPath);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
}

function prepareOfflineAssets() {
    copyPackageFile('qrcodejs', 'qrcode.min.js', 'qrcode.min.js');
    copyPackageFile('jszip', 'dist/jszip.min.js', 'jszip.min.js');
    copyPackageFile('socket.io', 'client-dist/socket.io.min.js', 'socket.io.min.js');
    copyPackageFile('qrcodejs', 'LICENSE', 'licenses/qrcodejs.LICENSE');
    copyPackageFile('jszip', 'LICENSE.markdown', 'licenses/jszip.LICENSE.markdown');
    copyPackageFile('socket.io', 'LICENSE', 'licenses/socket.io.LICENSE');
    copyPackageFile(
        '@fortawesome/fontawesome-free',
        'css/all.min.css',
        'fontawesome/css/all.min.css'
    );
    copyPackageFile(
        '@fortawesome/fontawesome-free',
        'LICENSE.txt',
        'licenses/fontawesome-free.LICENSE.txt'
    );

    const sourceFonts = path.join(root, 'node_modules', '@fortawesome', 'fontawesome-free', 'webfonts');
    if (!fs.existsSync(sourceFonts)) {
        throw new Error(`Missing Font Awesome webfonts: ${sourceFonts}`);
    }
    fs.cpSync(sourceFonts, path.join(vendor, 'fontawesome', 'webfonts'), { recursive: true });
}

if (require.main === module) {
    try {
        prepareOfflineAssets();
        console.log(`Offline browser assets prepared in ${vendor}`);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { prepareOfflineAssets };
