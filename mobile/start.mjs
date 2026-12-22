import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { start } from './server.mjs';

const dir = new URL('./data/', import.meta.url);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const instance = await start({ database: fileURLToPath(new URL('ytct.sqlite', dir)), origin: process.env.YTCT_ORIGIN || '' });
console.log('YTCT Remote ready. Pair locally at http://' + instance.adminHost);
if (process.send) process.send('ready');
