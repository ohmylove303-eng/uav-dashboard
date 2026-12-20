import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { staticFiles } from '../static-files.js';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const stageDir = path.join(rootDir, '.pages-stage');


const vworldRuntimeArtifact = {
  source: 'scripts/templates/vworld.local.disabled.js',
  destination: 'vworld.local.js',
  mode: 'key_free_disabled'
};
const officialFootprintCache = {
  destination: 'official-footprint-cache.json',
  fallback: '[]\n'
};

async function resetStageDir() {
  await fs.rm(stageDir, { recursive: true, force: true });
  await fs.mkdir(stageDir, { recursive: true });
}

async function copyFileRelative(relativePath) {
  return copyFile(path.join(rootDir, relativePath), relativePath);
}

async function copyFile(source, destinationRelativePath) {
  const src = source;
  const dest = path.join(stageDir, destinationRelativePath);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(src, dest);
}

async function main() {
  await resetStageDir();

  for (const relativePath of staticFiles) {
    await copyFileRelative(relativePath);
  }

  await copyFile(
    path.join(rootDir, vworldRuntimeArtifact.source),
    vworldRuntimeArtifact.destination
  );
  await fs.writeFile(path.join(stageDir, officialFootprintCache.destination), officialFootprintCache.fallback);

  const stagedIndex = await fs.readFile(path.join(stageDir, 'index.html'), 'utf8');
  if (stagedIndex.includes('/api/vworld-wms?key=')) {
    throw new Error('staged index must not include a browser VWorld key in WMS URLs');
  }

  try {
    await fs.access(path.join(stageDir, 'functions', '[[path]].js'));
    throw new Error('Pages Functions must remain at the project root for Wrangler compilation, not in public assets');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const manifest = {
    stageDir,
    copiedFiles: [...staticFiles, vworldRuntimeArtifact.destination, officialFootprintCache.destination],
    copiedDirs: [],
    vworldRuntimeArtifact: {
      source: vworldRuntimeArtifact.source,
      mode: vworldRuntimeArtifact.mode
    },
    officialFootprintCache: {
      source: 'empty_fallback'
    },
    excludedFiles: ['runtime-config.js', 'functions/**'],
    requiredFunctionSource: 'functions/[[path]].js',
    note: 'Run Wrangler from the project root so Pages compiles functions/ while .pages-stage supplies only public assets.'
  };

  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

main().catch((error) => {
  console.error('[prepare-pages-stage] failed:', error);
  process.exitCode = 1;
});
