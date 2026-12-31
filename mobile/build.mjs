import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { serverOrigin } from './src/policy.mjs';

const suggested = process.env.LITERACY_MOBILE_SERVER || '';
if (suggested && !serverOrigin(suggested)) throw Error('Expected a Literacy HTTPS origin');
await mkdir('www', { recursive: true });
await copyFile('../brand/logo.svg', 'www/logo.svg');
await copyFile('src/index.html', 'www/index.html');
await build({
  entryPoints: ['src/main.js'], outfile: 'www/app.js', bundle: true, target: 'es2021',
  define: { SUGGESTED_SERVER: JSON.stringify(suggested) },
});
