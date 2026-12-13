import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Database } from './database.js';
import { z } from 'zod';
import { sunsetChessContract } from './data-contract/index.js';
import { checkDatabase } from './database.js';
import { DomainError, NotFoundError, StartedGameError, ValidationError } from './errors.js';
import { createMcpServer, isReadOnlyMcpRequest } from './mcp.js';
import type { ChessRepository } from './repository.js';
import { ResourceService } from './resources.js';
import type { SunsetAuthentication } from './auth.js';
import { productVersion, sourceRevision } from './version.js';

const mimeTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
};

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

type PathSemantics = Pick<typeof posix, 'isAbsolute' | 'relative' | 'sep'>;

export function isContainedPath(
  root: string,
  candidate: string,
  paths: PathSemantics = { isAbsolute, relative, sep },
): boolean {
  const fromRoot = paths.relative(root, candidate);
  return fromRoot !== ''
    && !paths.isAbsolute(fromRoot)
    && fromRoot !== '..'
    && !fromRoot.startsWith(`..${paths.sep}`);
}

export function allowedHostAuthority(authority: string | undefined): boolean {
  if (!authority || /[/?#@\s]/.test(authority)) return false;
  try {
    const url = new URL(`http://${authority}/`);
    return !url.username && !url.password && loopbackHosts.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function allowedOriginValue(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return url.protocol === 'http:'
      && loopbackHosts.has(url.hostname.toLowerCase())
      && !url.username
      && !url.password
      && url.pathname === '/'
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}

async function parseJson(req: IncomingMessage, maximumBytes = 1_000_000): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
      req.off('error', onError);
    };
    const reject = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectBody(error);
    };
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maximumBytes) {
        reject(new Error('Request body is too large.'));
        req.resume();
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        resolveBody(body ? JSON.parse(body) : undefined);
      } catch (error) {
        rejectBody(error);
      }
    };
    const onAborted = () => reject(new Error('Request was aborted.'));
    const onError = (error: Error) => reject(error);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
    req.on('error', onError);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export function createSunsetServer(
  repository: ChessRepository,
  db: Database,
  publicDirectory = resolve(process.cwd(), 'dist'),
  security: { auth?: SunsetAuthentication; publicOrigin?: string } = {},
) {
  const publicOrigin = security.auth?.publicOrigin ?? security.publicOrigin;
  const publicAuthority = publicOrigin ? new URL(publicOrigin).host : undefined;
  const resources = new ResourceService(repository);
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      // Default test/local behaviour is unchanged. Configured deployments accept only
      // their canonical authority; loopback is additionally permitted for health probes.
      const hostAllowed = publicAuthority
        ? req.headers.host === publicAuthority
          || (url.pathname === '/health' && allowedHostAuthority(req.headers.host))
        : allowedHostAuthority(req.headers.host);
      const originAllowed = publicOrigin
        ? !req.headers.origin || req.headers.origin === publicOrigin
        : allowedOriginValue(req.headers.origin);
      if (!hostAllowed || !originAllowed) {
        sendJson(res, 403, { error: 'Forbidden host or origin.' });
        return;
      }
      if (url.pathname === '/health') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
        (await checkDatabase(db));
        return sendJson(res, 200, {
          ok: true, service: 'sunset-chess', database: 'available',
          version: productVersion, revision: sourceRevision,
        });
      }
      if (security.auth && !await security.auth.handle(req, res, url)) return;
      const canWrite = security.auth ? security.auth.canWrite(req) : true;
      if (!canWrite && url.pathname !== '/mcp' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? '')) {
        return sendJson(res, 403, { error: 'User access is read-only. Administrator role required.', code: 'read_only' });
      }
      if (url.pathname === '/api/contract' || url.pathname === '/.well-known/sunset-chess-contract') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
        return sendJson(res, 200, sunsetChessContract);
      }
      const resourceMatch = url.pathname.match(/^\/api\/resources\/([^/]+)(?:\/([^/]+))?$/);
      if (resourceMatch) {
        const kind = decodeURIComponent(resourceMatch[1]);
        const id = resourceMatch[2] === undefined ? undefined : decodeURIComponent(resourceMatch[2]);
        if (req.method === 'GET') {
          if (id !== undefined) return sendJson(res, 200, { resource: (await resources.get(kind, id)) });
          const numberParameter = (name: string): number | undefined => {
            const value = url.searchParams.get(name);
            if (value === null) return undefined;
            if (!/^\d+$/.test(value)) throw new ValidationError(`${name} must be a positive integer.`);
            return Number(value);
          };
          return sendJson(res, 200, {
            resources: (await resources.query(kind, {
              limit: numberParameter('limit'),
              eventId: numberParameter('eventId'),
              playerId: numberParameter('playerId'),
            })),
          });
        }
        if (req.method === 'POST' && id === undefined) {
          const created = (await resources.create(kind, await parseJson(req, 16_384)));
          return sendJson(res, 201, created);
        }
        if (req.method === 'PATCH' && id !== undefined) {
          return sendJson(res, 200, {
            resource: (await resources.update(kind, id, await parseJson(req, 16_384))),
          });
        }
        if (req.method === 'DELETE' && id !== undefined) {
          return sendJson(res, 200, { resource: (await resources.delete(kind, id)) });
        }
        return sendJson(res, 405, { error: 'Method not allowed.' });
      }
      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'MCP requires POST.' });
        let body: unknown;
        try {
          body = await parseJson(req, 64 * 1024);
        } catch (error) {
          return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid JSON body.' });
        }
        if (!canWrite && !isReadOnlyMcpRequest(body)) {
          return sendJson(res, 403, { error: 'User access permits read-only MCP methods and tools only.', code: 'read_only' });
        }
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined, maxRequestBodySize: 64 * 1024,
        });
        const server = createMcpServer(repository);
        res.on('close', () => void transport.close());
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }
      if (url.pathname === '/api/sessions') {
        if (req.method === 'GET') {
          return sendJson(res, 200, { sessions: (await repository.listClubSessions()) });
        }
        if (req.method === 'POST') {
          return sendJson(res, 201, { session: (await repository.createClubSession()) });
        }
        return sendJson(res, 405, { error: 'Method not allowed.' });
      }
      const sessionGamesMatch = url.pathname.match(/^\/api\/sessions\/(\d+)\/games$/);
      if (sessionGamesMatch) {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
        const session = (await repository.getClubSession(Number(sessionGamesMatch[1])));
        return sendJson(res, 200, {
          games: [
            ...(await repository.listJoinedGames('ongoing', undefined, session.id)),
            ...(await repository.listJoinedGames('finished', undefined, session.id)),
          ],
        });
      }
      const sessionCloseMatch = url.pathname.match(/^\/api\/sessions\/(\d+)\/close$/);
      if (sessionCloseMatch) {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
        }
        const body = await parseJson(req, 4096);
        const resolution = (body as { resolution?: unknown } | null)?.resolution;
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).length !== 1
          || (resolution !== 'draw' && resolution !== 'cancel')) {
          return sendJson(res, 400, { error: 'Body must contain only resolution: draw or cancel.' });
        }
        return sendJson(res, 200, {
          session: (await repository.closeClubSession(
            Number(sessionCloseMatch[1]),
            resolution,
          )),
        });
      }
      const sessionPairingModeMatch = url.pathname.match(/^\/api\/sessions\/(\d+)\/pairing-mode$/);
      if (sessionPairingModeMatch) {
        if (req.method !== 'PATCH') return sendJson(res, 405, { error: 'Method not allowed.' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
        }
        const body = await parseJson(req, 4096);
        const pairingMode = (body as { pairingMode?: unknown } | null)?.pairingMode;
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).length !== 1 || pairingMode !== 'club-session-pairing-1') {
          return sendJson(res, 400, {
            error: 'Body must contain only pairingMode: club-session-pairing-1.',
          });
        }
        return sendJson(res, 200, {
          session: (await repository.updateClubSessionPairingMode(
            Number(sessionPairingModeMatch[1]),
            pairingMode,
          )),
        });
      }
      const sessionMatch = url.pathname.match(/^\/api\/sessions\/(\d+)$/);
      if (sessionMatch) {
        if (req.method === 'DELETE') {
          return sendJson(res, 200, {
            session: (await repository.softDeleteClubSession(Number(sessionMatch[1]))),
          });
        }
        if (req.method !== 'PATCH') return sendJson(res, 405, { error: 'Method not allowed.' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
        }
        const body = await parseJson(req, 4096);
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).length !== 1 || typeof (body as { name?: unknown }).name !== 'string') {
          return sendJson(res, 400, { error: 'Body must contain only a string name.' });
        }
        return sendJson(res, 200, {
          session: (await repository.updateClubSessionName(
            Number(sessionMatch[1]),
            (body as { name: string }).name,
          )),
        });
      }
      if (url.pathname === '/api/games') {
        const rawEventId = url.searchParams.get('eventId');
        if (rawEventId !== null && !/^\d+$/.test(rawEventId)) {
          return sendJson(res, 400, { error: 'eventId must be a positive integer.' });
        }
        const eventId = rawEventId === null ? undefined : Number(rawEventId);
        if (req.method === 'GET') {
          return sendJson(res, 200, {
            games: (await repository.listJoinedGames('ongoing', undefined, eventId)),
            recentGames: (await repository.listJoinedGames('finished', 20, eventId)),
          });
        }
        if (req.method === 'POST') {
          return sendJson(res, 201, {
            game: (await repository.createEmptyGame(() => new Date().toISOString(), eventId)),
          });
        }
        return sendJson(res, 405, { error: 'Method not allowed.' });
      }
      if (url.pathname === '/api/leaderboard') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
        const rawLimit = url.searchParams.get('limit');
        const rawEventId = url.searchParams.get('eventId');
        if (rawLimit !== null && !/^\d+$/.test(rawLimit)) {
          return sendJson(res, 400, { error: 'limit must be an integer between 1 and 200.' });
        }
        if (rawEventId !== null && !/^\d+$/.test(rawEventId)) {
          return sendJson(res, 400, { error: 'eventId must be a positive integer.' });
        }
        try {
          return sendJson(res, 200, {
            leaderboard: (await repository.listLeaderboard(
              rawLimit === null ? 100 : Number(rawLimit),
              rawEventId === null ? undefined : Number(rawEventId),
            )),
          });
        } catch (error) {
          if (error instanceof z.ZodError) {
            return sendJson(res, 400, {
              error: 'Resource input does not conform to the application contract.',
              code: 'validation',
              issues: error.issues,
            });
          }
          if (error instanceof DomainError) {
            return sendJson(res, 400, { error: error.message, code: error.code });
          }
          throw error;
        }
      }
      if (url.pathname === '/api/players') {
        if (req.method === 'GET') {
          const rawGameId = url.searchParams.get('gameId');
          if (rawGameId !== null && !/^\d+$/.test(rawGameId)) {
            return sendJson(res, 400, { error: 'gameId must be a positive integer.' });
          }
          try {
            return sendJson(res, 200, {
              players: rawGameId === null
                ? (await repository.listLeaderboard(200))
                : (await repository.listSeatOptions(Number(rawGameId))),
            });
          } catch (error) {
            if (error instanceof DomainError) {
              return sendJson(res, error.code === 'not_found' ? 404
                : error.code === 'conflict' ? 409
                  : error.code === 'capability_not_supported' ? 405 : 400, {
                error: error.message,
                code: error.code,
              });
            }
            throw error;
          }
        }
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
        }
        let body: unknown;
        try {
          body = await parseJson(req, 4096);
        } catch (error) {
          return sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Invalid JSON body.',
          });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).length !== 1 || typeof (body as { name?: unknown }).name !== 'string') {
          return sendJson(res, 400, { error: 'Body must contain only a string name.' });
        }
        try {
          return sendJson(res, 201, {
            player: (await repository.createPlayer((body as { name: string }).name)),
          });
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'conflict' ? 409 : 400, {
              error: error.message,
              code: error.code,
            });
          }
          throw error;
        }
      }
      const playerMoveMatch = url.pathname.match(/^\/api\/players\/(\d+)\/move$/);
      if (playerMoveMatch) {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
        }
        let body: unknown;
        try {
          body = await parseJson(req, 1024);
        } catch (error) {
          return sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Invalid JSON body.',
          });
        }
        const parsed = z.object({
          destinationGameId: z.number().int().positive(),
          overrideStarted: z.boolean().optional(),
        }).strict().safeParse(body);
        if (!parsed.success) return sendJson(res, 400, {
          error: 'Body must contain destinationGameId as a positive integer and optionally boolean overrideStarted.',
        });
        try {
          return sendJson(res, 200, {
            game: (await repository.moveWaitingPlayer(
              Number(playerMoveMatch[1]),
              parsed.data.destinationGameId,
              parsed.data.overrideStarted,
            )),
          });
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400, {
              error: error.message,
              code: error.code,
              requiresStartedOverride: error instanceof StartedGameError,
            });
          }
          throw error;
        }
      }
      if (url.pathname === '/api/players/resolve') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
        const scanningIdentifier = url.searchParams.get('scanningIdentifier');
        if (scanningIdentifier === null) {
          return sendJson(res, 400, { error: 'scanningIdentifier is required.' });
        }
        try {
          return sendJson(res, 200, {
            player: (await repository.getPlayerByScanningIdentifier(scanningIdentifier)),
          });
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'not_found' ? 404 : 400, {
              error: error.message,
              code: error.code,
            });
          }
          throw error;
        }
      }
      const playerScanningIdentifierMatch =
        url.pathname.match(/^\/api\/players\/(\d+)\/scanning-identifier$/);
      if (playerScanningIdentifierMatch) {
        if (req.method !== 'PUT') return sendJson(res, 405, { error: 'Method not allowed.' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
        }
        let body: unknown;
        try {
          body = await parseJson(req, 4096);
        } catch (error) {
          return sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Invalid JSON body.',
          });
        }
        const record = body as { scanningIdentifier?: unknown; transfer?: unknown } | null;
        if (!record || typeof record !== 'object' || Array.isArray(record)
          || !Object.keys(record).every((key) => key === 'scanningIdentifier' || key === 'transfer')
          || typeof record.scanningIdentifier !== 'string'
          || (record.transfer !== undefined && typeof record.transfer !== 'boolean')) {
          return sendJson(res, 400, {
            error: 'Body must contain a string scanningIdentifier and optional boolean transfer.',
          });
        }
        const playerId = Number(playerScanningIdentifierMatch[1]);
        try {
          const existing = await (async () => {
            try {
              return (await repository.getPlayerByScanningIdentifier(record.scanningIdentifier as string));
            } catch (error) {
              if (error instanceof NotFoundError) return null;
              throw error;
            }
          })();
          if (existing && existing.id !== playerId && record.transfer !== true) {
            return sendJson(res, 409, {
              error: `Scanning identifier is already assigned to ${existing.name}.`,
              code: 'conflict',
              existingPlayer: existing,
            });
          }
          return sendJson(res, 200, (await repository.assignPlayerScanningIdentifier(
            playerId,
            record.scanningIdentifier,
            record.transfer === true,
          )));
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'not_found' ? 404
              : error.code === 'conflict' ? 409 : 400, {
              error: error.message,
              code: error.code,
            });
          }
          throw error;
        }
      }
      const profileMatch = url.pathname.match(/^\/api\/players\/(\d+)\/profile$/);
      if (profileMatch) {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
        const rawLimit = url.searchParams.get('recentLimit');
        if (rawLimit !== null && !/^\d+$/.test(rawLimit)) {
          return sendJson(res, 400, { error: 'recentLimit must be an integer between 1 and 50.' });
        }
        try {
          return sendJson(res, 200, {
            profile: (await repository.getPlayerProfile(
              Number(profileMatch[1]),
              rawLimit === null ? 10 : Number(rawLimit),
            )),
          });
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'not_found' ? 404 : 400, {
              error: error.message,
              code: error.code,
            });
          }
          throw error;
        }
      }
      const playerMatch = url.pathname.match(/^\/api\/players\/(\d+)$/);
      if (playerMatch) {
        if (req.method !== 'GET' && req.method !== 'DELETE' && req.method !== 'PATCH') {
          return sendJson(res, 405, { error: 'Method not allowed.' });
        }
        try {
          if (req.method === 'PATCH') {
            if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
              return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
            }
            let body: unknown;
            try {
              body = await parseJson(req, 4096);
            } catch (error) {
              return sendJson(res, 400, {
                error: error instanceof Error ? error.message : 'Invalid JSON body.',
              });
            }
            if (!body || typeof body !== 'object' || Array.isArray(body)
              || Object.keys(body).length !== 1 || typeof (body as { name?: unknown }).name !== 'string') {
              return sendJson(res, 400, { error: 'Body must contain only a string name.' });
            }
            return sendJson(res, 200, {
              player: (await repository.updatePlayerName(
                Number(playerMatch[1]),
                (body as { name: string }).name,
              )),
            });
          }
          return sendJson(res, 200, {
            player: req.method === 'DELETE'
              ? (await repository.deletePlayer(Number(playerMatch[1])))
              : (await repository.getPlayer(Number(playerMatch[1]))),
          });
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400, {
              error: error.message,
              code: error.code,
            });
          }
          throw error;
        }
      }
      const resultMatch = url.pathname.match(/^\/api\/games\/(\d+)\/result$/);
      if (resultMatch) {
        if (req.method !== 'PATCH') return sendJson(res, 405, { error: 'Method not allowed.' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
        }
        let body: unknown;
        try {
          body = await parseJson(req, 1024);
        } catch (error) {
          return sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Invalid JSON body.',
          });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).length !== 1 || !('result' in body)) {
          return sendJson(res, 400, { error: 'Body must contain only result.' });
        }
        try {
          const gameId = Number(resultMatch[1]);
          (await repository.finalizeGame(
            gameId,
            (body as { result: '1-0' | '0-1' | '1/2-1/2' }).result,
          ));
          const game = (await repository.listJoinedGames('finished')).find(
            (candidate) => candidate.id === gameId,
          );
          if (!game) throw new Error('Completed game could not be reloaded.');
          return sendJson(res, 200, { game });
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'conflict' ? 409 : error.code === 'not_found' ? 404 : 400, {
              error: error.message,
              code: error.code,
            });
          }
          throw error;
        }
      }
      const startMatch = url.pathname.match(/^\/api\/games\/(\d+)\/start$/);
      if (startMatch) {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
        let start = true;
        if (req.headers['content-type'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0
          || req.headers['transfer-encoding'] !== undefined) {
          if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
            return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
          }
          let body: unknown;
          try {
            body = await parseJson(req, 1024);
          } catch (error) {
            return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid JSON body.' });
          }
          const parsed = z.object({ start: z.boolean() }).strict().safeParse(body);
          if (!parsed.success) return sendJson(res, 400, { error: 'Body must contain only boolean start.' });
          start = parsed.data.start;
        }
        const id = Number(startMatch[1]);
        (await repository.updateGameResource(id, { start }));
        return sendJson(res, 200, {
          game: (await repository.listJoinedGames()).find((game) => game.id === id),
        });
      }
      const switchMatch = url.pathname.match(/^\/api\/games\/(\d+)\/switch-sides$/);
      if (switchMatch) {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
        }
        let body: unknown;
        try {
          body = await parseJson(req, 1024);
        } catch (error) {
          return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid JSON body.' });
        }
        const parsed = z.object({ overrideStarted: z.boolean().optional() }).strict().safeParse(body);
        if (!parsed.success) return sendJson(res, 400, { error: 'Body may contain only boolean overrideStarted.' });
        const id = Number(switchMatch[1]);
        try {
          (await repository.updateGameResource(id, { swapSides: true, overrideStarted: parsed.data.overrideStarted }));
          const game = (await repository.listJoinedGames()).find((candidate) => candidate.id === id);
          if (!game) throw new Error('Switched game could not be reloaded.');
          return sendJson(res, 200, { game });
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400, {
              error: error.message, code: error.code, requiresStartedOverride: error instanceof StartedGameError,
            });
          }
          throw error;
        }
      }
      const seatMatch = url.pathname.match(/^\/api\/games\/(\d+)\/seats\/(black|white)$/);
      if (seatMatch) {
        if (req.method !== 'PATCH') return sendJson(res, 405, { error: 'Method not allowed.' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
        }
        let body: unknown;
        try {
          body = await parseJson(req, 1024);
        } catch (error) {
          return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid JSON body.' });
        }
        const parsed = z.object({
          playerId: z.number().int().min(1000).max(2000).nullable(),
          overrideStarted: z.boolean().optional(),
        }).strict().safeParse(body);
        if (!parsed.success) return sendJson(res, 400, {
          error: 'Body must contain playerId as an integer between 1000 and 2000 or null, and optionally boolean overrideStarted.',
        });
        try {
          (await repository.updateGameSeat(
              Number(seatMatch[1]),
              seatMatch[2] as 'black' | 'white',
              parsed.data.playerId,
              parsed.data.overrideStarted,
            ));
          return sendJson(res, 200, {
            game: (await repository.listJoinedGames()).find((game) => game.id === Number(seatMatch[1])),
          });
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400, {
              error: error.message, code: error.code, requiresStartedOverride: error instanceof StartedGameError,
            });
          }
          throw error;
        }
      }
      const gameMatch = url.pathname.match(/^\/api\/games\/(\d+)$/);
      if (gameMatch) {
        if (req.method === 'GET') {
          return sendJson(res, 200, { game: (await repository.getGameDetails(Number(gameMatch[1]))) });
        }
        if (req.method !== 'DELETE') return sendJson(res, 405, { error: 'Method not allowed.' });
        let reason: string | undefined;
        let overrideStarted = false;
        let unfinishedOnly = false;
        if (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') {
          if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
            return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
          }
          let body: unknown;
          try {
            body = await parseJson(req, 2048);
          } catch (error) {
            return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid JSON body.' });
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)
            || Object.keys(body).some((key) => key !== 'reason' && key !== 'overrideStarted' && key !== 'unfinishedOnly')
            || ('reason' in body && typeof (body as { reason: unknown }).reason !== 'string')
            || ('overrideStarted' in body && typeof (body as { overrideStarted: unknown }).overrideStarted !== 'boolean')
            || ('unfinishedOnly' in body && typeof (body as { unfinishedOnly: unknown }).unfinishedOnly !== 'boolean')) {
            return sendJson(res, 400, { error: 'Body may contain only a string reason and boolean overrideStarted and unfinishedOnly.' });
          }
          reason = (body as { reason?: string }).reason;
          overrideStarted = (body as { overrideStarted?: boolean }).overrideStarted ?? false;
          unfinishedOnly = (body as { unfinishedOnly?: boolean }).unfinishedOnly ?? false;
        }
        try {
          return sendJson(res, 200, {
            game: (await repository.cancelGame(Number(gameMatch[1]), reason, undefined, overrideStarted, unfinishedOnly)),
          });
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400, {
              error: error.message, code: error.code,
            });
          }
          throw error;
        }
      }
      const checkoutMatch = url.pathname.match(/^\/api\/sessions\/(\d+)\/check-ins\/(\d+)$/);
      if (checkoutMatch) {
        if (req.method !== 'DELETE') return sendJson(res, 405, { error: 'Method not allowed.' });
        return sendJson(res, 200, {
          checkIn: (await repository.checkOutPlayer(Number(checkoutMatch[1]), Number(checkoutMatch[2]))),
        });
      }
      const sessionCheckInMatch = url.pathname.match(/^\/api\/sessions\/(\d+)\/check-ins$/);
      if (url.pathname === '/api/check-ins' || sessionCheckInMatch) {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { error: 'Content-Type must be application/json.' });
        }
        let body: unknown;
        try {
          body = await parseJson(req, 4096);
        } catch (error) {
          return sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Invalid JSON body.',
          });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).some((key) => key !== 'playerId' && key !== 'name')) {
          return sendJson(res, 400, { error: 'Body must contain only playerId and name.' });
        }
        const { playerId, name } = body as Record<string, unknown>;
        if (!Number.isInteger(playerId) || typeof name !== 'string') {
          return sendJson(res, 400, { error: 'playerId must be an integer and name must be a string.' });
        }
        try {
          return sendJson(res, 200, (await repository.checkInPlayer({
            id: playerId as number,
            name,
          }, undefined, undefined, sessionCheckInMatch ? Number(sessionCheckInMatch[1]) : undefined)));
        } catch (error) {
          if (error instanceof DomainError) {
            return sendJson(res, error.code === 'conflict' ? 409 : 400, {
              error: error.message,
              code: error.code,
            });
          }
          throw error;
        }
      }
      if (url.pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'Unknown API path.' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'Method not allowed.' });
      }
      const requested = url.pathname === '/' ? '/index.html' : url.pathname;
      const file = resolve(publicDirectory, `.${requested}`);
      const withinPublic = isContainedPath(resolve(publicDirectory), file);
      if (withinPublic && existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, { 'content-type': mimeTypes[extname(file)] ?? 'application/octet-stream' });
        if (req.method === 'HEAD') return res.end();
        createReadStream(file).pipe(res);
        return;
      }
      const acceptsHtml = req.headers.accept?.includes('text/html');
      if (acceptsHtml && !extname(url.pathname)) {
        const index = join(publicDirectory, 'index.html');
        res.writeHead(200, { 'content-type': mimeTypes['.html'] });
        if (req.method === 'HEAD') return res.end();
        createReadStream(index).pipe(res);
        return;
      }
      sendJson(res, 404, { error: 'Not found.' });
    } catch (error) {
      if (error instanceof DomainError) {
        return sendJson(res, error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400, {
          error: error.message,
          code: error.code,
        });
      }
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}
