import { openDatabase } from './database.js';
import { createSunsetServer } from './httpServer.js';
import { ChessRepository } from './repository.js';
import { createEntraAuthentication, readEntraAuthConfig } from './auth.js';
import { PostgresAccessRequestStore } from './accessRequests.js';

// Fail closed before opening the database or starting a listener, in every environment.
const authConfig = readEntraAuthConfig();
const port = Number(process.env.PORT ?? 4180);
const host = process.env.HOST ?? '127.0.0.1';
const db = await openDatabase();
const auth = createEntraAuthentication(authConfig, {
  accessRequests: authConfig.accessRequests ? new PostgresAccessRequestStore(db) : undefined,
});
const server = createSunsetServer(new ChessRepository(db), db, undefined, { auth });

server.listen(port, host, () => {
  console.log(`Sunset Chess listening at http://${host}:${port}`);
});

function shutdown(): void {
  server.close(() => {
    void db.close().then(() => process.exit(0), (error: unknown) => {
      console.error('Database shutdown failed.', error);
      process.exitCode = 1;
    });
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
