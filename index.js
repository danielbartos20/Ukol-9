import { serve } from '@hono/node-server';
import { drizzle } from "drizzle-orm/libsql";
import { createApp } from './app.js';

const db = drizzle({
  connection: "file:db.sqlite",
  logger: true,
});
const { app, injectWebSocket } = createApp(db);

const server = serve({ fetch: app.fetch, port: 8080 }, function (info) {
  console.log(`Server spuštěn na adrese http://localhost:${info.port}`);
});

injectWebSocket(server);