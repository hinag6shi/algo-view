import { readFileSync } from 'node:fs';

const tag = process.argv[2] ?? '';
const expected = tag.replace(/^v/, '');

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(expected)) {
  throw new Error(`Expected a semantic version tag, got: ${tag || '(empty)'}`);
}

function read(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

const packageJson = JSON.parse(read('package.json'));
const packageLock = JSON.parse(read('package-lock.json'));
const tauri = JSON.parse(read('src-tauri/tauri.conf.json'));
const cargoToml = read('src-tauri/Cargo.toml');
const cargoLock = read('Cargo.lock');
const archBuild = read('packaging/arch/PKGBUILD');

const lockPackage = cargoLock.match(/\[\[package\]\]\nname = "algo-view"\nversion = "([^"]+)"/);
const actual = {
  'package.json': packageJson.version,
  'package-lock.json': packageLock.packages?.['']?.version,
  'Tauri config': tauri.version,
  'Cargo.toml': cargoToml.match(/^version = "([^"]+)"$/m)?.[1],
  'Cargo.lock': lockPackage?.[1],
  'Arch PKGBUILD': archBuild.match(/^pkgver=(.+)$/m)?.[1],
};

const mismatches = Object.entries(actual).filter(([, version]) => version !== expected);
if (mismatches.length) {
  const details = mismatches.map(([file, version]) => `${file}: ${version ?? '(missing)'}`).join('\n');
  throw new Error(`Release tag ${tag} does not match app/package versions:\n${details}`);
}

console.log(`Release version ${expected} matches package.json and lockfile, Tauri, Cargo and Arch PKGBUILD.`);
