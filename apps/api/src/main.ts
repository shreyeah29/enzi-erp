import { createApp } from './bootstrap.js';
import { loadEnv } from './platform/config/env.js';

const env = loadEnv();
const app = await createApp();
await app.listen(env.API_PORT, '0.0.0.0');
console.log(`enzi-api ${env.APP_VERSION} listening on :${env.API_PORT} (${env.NODE_ENV})`);
