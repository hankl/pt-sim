import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildApp, createDefaultState } from './app.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const state = createDefaultState();
const app = buildApp(state);

await app.register(fastifyStatic, { root: join(__dirname, '..', 'public'), prefix: '/' });

const port = Number(process.env.PORT ?? 5178);
const host = process.env.HOST ?? '127.0.0.1';
await app.listen({ port, host });
console.log(`pt-sim 练习台已启动：http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);