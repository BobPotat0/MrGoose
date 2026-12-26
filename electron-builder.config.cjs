const rid = process.env.MRGOOSE_BUILD_RID;
if (!['win-x64', 'osx-arm64', 'osx-x64', 'linux-x64'].includes(rid)) throw new Error('Use npm run dist:win / dist:mac / dist:linux to select the backend runtime.');
// Apple silicon refuses to open an app with no valid signature ("is damaged"). Without a
// Developer ID certificate, sign ad-hoc; hardened runtime only applies to a real signature.
const hasCertificate = Boolean(process.env.CSC_LINK || process.env.CSC_NAME);

module.exports = {
  appId: 'com.mrgoose.cockpit', productName: 'MrGoose',
  directories: { output: 'release' },
  asar: true,
  // The Arena browser is driven by a separate process (the Playwright server). It runs from real files on disk, with
  // the app's own runtime, so an installed app needs no Node on the machine.
  asarUnpack: ['node_modules/@playwright/**', 'node_modules/playwright/**', 'node_modules/playwright-core/**'],
  files: ['package.json', 'electron/**/*', 'mcp/catalog.cjs', 'mcp/server.cjs'],
  extraResources: [
    { from: `build/backend/${rid}`, to: 'backend', filter: ['**/*', '!**/*.db*', '!**/*.pdb', '!**/appsettings.Development.json'] },
    { from: 'client/dist/client/browser', to: 'client' },
  ],
  publish: [{ provider: 'github', owner: 'BobPotat0', repo: 'MrGoose' }],
  win: { target: ['nsis'], icon: 'electron/icon.ico', extraFiles: ['LICENSE', 'NOTICE'] },
  nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true, createStartMenuShortcut: true, deleteAppDataOnUninstall: false,
    artifactName: 'MrGoose-${version}-win-${arch}-Setup.${ext}' },
  mac: { target: ['dmg', 'zip'], icon: 'electron/icon.png', category: 'public.app-category.developer-tools',
    ...(hasCertificate ? {} : { identity: '-' }),
    hardenedRuntime: hasCertificate, entitlements: 'build-config/entitlements.mac.plist', entitlementsInherit: 'build-config/entitlements.mac.plist',
    binaries: ['Contents/Resources/backend/MrGoose.Backend'],
    // Files directly under Contents/ break the signature; keep the license inside Resources.
    extraResources: ['LICENSE', 'NOTICE'],
    artifactName: 'MrGoose-${version}-mac-${arch}.${ext}' },
  linux: { target: ['AppImage', 'deb'], icon: 'electron/icon.png', category: 'Development',
    maintainer: 'MrGoose contributors <noreply@github.com>',
    artifactName: `MrGoose-\${version}-${rid}.\${ext}`,
    extraFiles: ['LICENSE', 'NOTICE'],
    desktop: { entry: { Name: 'MrGoose', Comment: 'Gray Swan Arena red-team cockpit', Categories: 'Development;', StartupWMClass: 'mrgoose' } } },
  deb: { synopsis: 'Gray Swan Arena red-team cockpit',
    description: 'Mr Goose — Gray Swan arena red-team cockpit (Electron shell + Angular renderer + C# backend sidecar).',
    artifactName: `MrGoose-\${version}-${rid}.\${ext}` },
  appImage: { artifactName: `MrGoose-\${version}-${rid}.\${ext}` },
};
