import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'dist');

async function buildUi() {
  const [template, css, bundled] = await Promise.all([
    fs.readFile(path.join(ROOT, 'ui', 'template.html'), 'utf8'),
    fs.readFile(path.join(ROOT, 'ui', 'styles.css'), 'utf8'),
    esbuild.build({
      entryPoints: [path.join(ROOT, 'ui', 'app.js')],
      bundle: true,
      minify: true,
      format: 'esm',
      target: ['es2022'],
      write: false,
    }),
  ]);

  const jsCode = bundled.outputFiles[0].text;
  const html = template
    .replace('/*__INLINE_CSS__*/', () => css)
    .replace('/*__INLINE_JS__*/', () => jsCode);

  const outPath = path.join(OUT_DIR, 'app.html');
  await fs.writeFile(outPath, html, 'utf8');
  console.log(`Built ${outPath} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KiB)`);
}

async function buildServer() {
  const outPath = path.join(OUT_DIR, 'server.mjs');
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'server.mjs')],
    bundle: true,
    minify: true,
    platform: 'node',
    format: 'esm',
    target: ['node18'],
    outfile: outPath,
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });
  const stat = await fs.stat(outPath);
  console.log(`Built ${outPath} (${(stat.size / 1024).toFixed(1)} KiB)`);
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  await Promise.all([buildUi(), buildServer()]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
