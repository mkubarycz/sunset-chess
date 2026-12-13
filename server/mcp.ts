import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { sunsetChessContract } from './data-contract/index.js';
import { DomainError } from './errors.js';
import type { ChessRepository } from './repository.js';
import { ResourceService } from './resources.js';
import { productVersion } from './version.js';

const playerId = z.number().int().min(1000).max(2000);
const gameId = z.number().int().positive();
const sessionId = z.number().int().positive();
const gameResult = z.enum(['1-0', '0-1', '1/2-1/2']);

const readTools = new Set([
  'contract-discover', 'resource-query', 'resource-get', 'player-list', 'player-get',
  'leaderboard-list', 'club-session-list', 'player-profile-get', 'game-list', 'game-get',
]);
const readMethods = new Set([
  'initialize', 'ping', 'notifications/initialized', 'notifications/cancelled',
  'tools/list', 'resources/list', 'resources/templates/list', 'resources/read', 'prompts/list', 'prompts/get',
]);

/** Fail closed for batches, unknown tools and future protocol methods. */
export function isReadOnlyMcpRequest(body: unknown): boolean {
  const parsed = z.object({
    method: z.string(),
    params: z.object({ name: z.string().optional() }).passthrough().optional(),
  }).passthrough().safeParse(body);
  return parsed.success && (readMethods.has(parsed.data.method)
    || (parsed.data.method === 'tools/call' && readTools.has(parsed.data.params?.name ?? '')));
}

function result(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
  };
}

async function domainResult(action: () => unknown) {
  try {
    return result(await action());
  } catch (error) {
    if (error instanceof z.ZodError) {
      const body = {
        error: {
          code: 'validation',
          message: 'Resource input does not conform to the application contract.',
          issues: error.issues,
        },
      };
      return { ...result(body), isError: true };
    }
    if (error instanceof DomainError) {
      const body = { error: { code: error.code, message: error.message } };
      return { ...result(body), isError: true };
    }
    throw error;
  }
}

export function createMcpServer(repository: ChessRepository): McpServer {
  const server = new McpServer(
    { name: 'sunset-chess', version: productVersion },
    { maxToolInputElements: 256 },
  );
  const resources = new ResourceService(repository);
  server.registerTool('contract-discover', {
    description: 'Discover the self-describing Sunset Chess application/resource contract, including schemas, relationships, capabilities, constraints, lifecycle rules, effects, errors, and events.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => result(sunsetChessContract));
  server.registerTool('resource-query', {
    description: 'Query common-envelope resources by kind and supported relationship filters.',
    inputSchema: {
      kind: z.string(),
      limit: z.number().int().min(1).max(200).optional(),
      eventId: z.number().int().positive().optional(),
      playerId: playerId.optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ kind, limit, eventId, playerId: queryPlayerId }) =>
    domainResult(async () => ({
      resources: (await resources.query(kind, { limit, eventId, playerId: queryPlayerId })),
    })));
  server.registerTool('resource-get', {
    description: 'Read one common-envelope resource by kind and stable identifier.',
    inputSchema: { kind: z.string(), id: z.string().min(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ kind, id }) => domainResult(async () => ({ resource: (await resources.get(kind, id)) })));
  server.registerTool('resource-create', {
    description: 'Create a resource through its declared domain operation and return atomic effects.',
    inputSchema: { kind: z.string(), spec: z.record(z.string(), z.unknown()) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ kind, spec }) => domainResult(async () => (await resources.create(kind, spec))));
  server.registerTool('resource-update', {
    description: 'Update mutable resource specification through declared lifecycle rules.',
    inputSchema: {
      kind: z.string(),
      id: z.string().min(1),
      spec: z.record(z.string(), z.unknown()),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ kind, id, spec }) =>
    domainResult(async () => ({ resource: (await resources.update(kind, id, spec)) })));
  server.registerTool('resource-delete', {
    description: 'Delete a resource only when its declared capability and lifecycle permit it.',
    inputSchema: { kind: z.string(), id: z.string().min(1) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ kind, id }) =>
    domainResult(async () => ({ resource: (await resources.delete(kind, id)) })));
  server.registerTool('player-list', {
    description: 'List every player ordered by id.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => domainResult(async () => ({ players: (await repository.listPlayers()) })));
  server.registerTool('player-get', {
    description: 'Get one player.',
    inputSchema: { id: playerId },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id }) => domainResult(async () => ({ player: (await repository.getPlayer(id)) })));
  server.registerTool('leaderboard-list', {
    description: 'List players by authoritative Elo, then games played, case-insensitive name, and id.',
    inputSchema: {
      limit: z.number().int().min(1).max(200).optional(),
      eventId: sessionId.optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ limit, eventId }) =>
    domainResult(async () => ({ leaderboard: (await repository.listLeaderboard(limit, eventId)) })));
  server.registerTool('club-session-list', {
    description: 'List Club Sessions with active state and checked-in player and game counts.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => domainResult(async () => ({ sessions: (await repository.listClubSessions()) })));
  server.registerTool('club-session-create', {
    description: 'Create and activate a Club Session. The server generates a date-based title when none is provided.',
    inputSchema: { name: z.string().trim().min(1).max(120).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ name }) => domainResult(async () => ({ session: (await repository.createClubSession(name)) })));
  server.registerTool('club-session-name-update', {
    description: 'Rename an existing Club Session.',
    inputSchema: { id: sessionId, name: z.string().trim().min(1).max(120) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id, name }) =>
    domainResult(async () => ({ session: (await repository.updateClubSessionName(id, name)) })));
  server.registerTool('club-session-pairing-mode-update', {
    description: 'Select the pairing policy for a Club Session.',
    inputSchema: { id: sessionId, pairingMode: z.literal('club-session-pairing-1') },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id, pairingMode }) =>
    domainResult(async () => ({ session: (await repository.updateClubSessionPairingMode(id, pairingMode)) })));
  server.registerTool('club-session-close', {
    description: 'Close an active Club Session. Draw finalizes fully seated games as draws and cancels incomplete games; cancel removes every unfinished game.',
    inputSchema: { id: sessionId, resolution: z.enum(['draw', 'cancel']) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ id, resolution }) =>
    domainResult(async () => ({ session: (await repository.closeClubSession(id, resolution)) })));
  server.registerTool('player-profile-get', {
    description: 'Get a player profile with Elo rank and record, recent completed games, and chronological immutable rating history.',
    inputSchema: {
      id: playerId,
      recentLimit: z.number().int().min(1).max(50).optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id, recentLimit }) =>
    domainResult(async () => ({ profile: (await repository.getPlayerProfile(id, recentLimit)) })));
  server.registerTool('player-upsert', {
    description: 'Idempotently create or update a player with a known ID, such as one read from a QR code or scanner.',
    inputSchema: { id: playerId, name: z.string().trim().min(1).max(80) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id, name }) => domainResult(async () => ({ player: (await repository.upsertPlayer(id, name)) })));
  server.registerTool('player-create', {
    description: 'Create a new player from a natural-language request using only their name; the server assigns an available random ID.',
    inputSchema: { name: z.string().trim().min(1).max(80) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ name }) => domainResult(async () => ({ player: (await repository.createPlayer(name)) })));
  server.registerTool('player-name-update', {
    description: 'Rename an existing player without changing their identity or rating history.',
    inputSchema: { id: playerId, name: z.string().trim().min(1).max(80) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id, name }) =>
    domainResult(async () => ({ player: (await repository.updatePlayerName(id, name)) })));
  server.registerTool('player-check-in', {
    description: 'Check in a player by known QR player ID and name. Atomically updates the player and returns their existing game, pairs them into the oldest waiting game, uses the lowest-numbered empty table, or creates a waiting game at the lowest available table.',
    inputSchema: { playerId, name: z.string().trim().min(1).max(80), eventId: sessionId.optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ playerId: id, name, eventId }) =>
    domainResult(async () => (await repository.checkInPlayer({ id, name }, undefined, undefined, eventId))));
  server.registerTool('player-check-out', {
    description: 'Check a player out of the specified active Club Session, releasing their unstarted seat. Finish or cancel a started game first.',
    inputSchema: { playerId, eventId: sessionId },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ playerId: id, eventId }) =>
    domainResult(async () => ({ checkIn: (await repository.checkOutPlayer(eventId, id)) })));
  server.registerTool('waiting-player-move', {
    description: 'Move a player who is waiting alone to another waiting table in the same event and close the table they vacated.',
    inputSchema: { playerId, destinationGameId: gameId, overrideStarted: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ playerId: id, destinationGameId, overrideStarted }) =>
    domainResult(async () => ({ game: (await repository.moveWaitingPlayer(id, destinationGameId, overrideStarted)) })));
  server.registerTool('player-delete', {
    description: 'Delete an unreferenced player.',
    inputSchema: { id: playerId },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ id }) => domainResult(async () => ({ player: (await repository.deletePlayer(id)) })));
  server.registerTool('game-list', {
    description: 'List every chess game ordered by id.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => domainResult(async () => ({ games: (await repository.listGames()) })));
  server.registerTool('game-get', {
    description: 'Get one chess game.',
    inputSchema: { id: gameId },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id }) => domainResult(async () => ({ game: (await repository.getGame(id)) })));
  server.registerTool('game-create', {
    description: 'Create a chess game between two existing, distinct players; the server automatically assigns the lowest available table number.',
    inputSchema: { blackPlayerId: playerId, whitePlayerId: playerId },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ blackPlayerId, whitePlayerId }) =>
    domainResult(async () => ({ game: (await repository.createGame(blackPlayerId, whitePlayerId)) })));
  server.registerTool('game-cancel', {
    description: 'Delete an unfinished game or audit-cancel a finished game when latest for both players.',
    inputSchema: { id: gameId, reason: z.string().trim().min(1).max(500).optional(), overrideStarted: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ id, reason, overrideStarted }) => domainResult(async () => ({ game: (await repository.cancelGame(id, reason, undefined, overrideStarted)) })));
  server.registerTool('game-delete', {
    description: 'Backward-compatible alias that deletes an unfinished game or audit-cancels a finished game.',
    inputSchema: { id: gameId, overrideStarted: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ id, overrideStarted }) => domainResult(async () => ({ game: (await repository.deleteGame(id, overrideStarted)) })));
  server.registerTool('game-start', {
    description: 'Set an unfinished game to Playing (start true, default) or back to Paired (start false). Playing requires both seats; Paired clears startedAt and unlocks seat edits.',
    inputSchema: { id: gameId, start: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id, start }) => domainResult(async () => ({ game: (await repository.updateGameResource(id, { start: start ?? true })) })));
  server.registerTool('game-seat-update', {
    description: 'Assign from the full roster, checking in the player and moving them from another same-event table. Explicit overrideStarted consent is required if either game has Started.',
    inputSchema: { id: gameId, side: z.enum(['black', 'white']), playerId: playerId.nullable(), overrideStarted: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ id, side, playerId: replacementId, overrideStarted }) =>
    domainResult(async () => ({ game: (await repository.updateGameSeat(id, side, replacementId, overrideStarted)) })));
  server.registerTool('game-result-set', {
    description: 'Finalize a fully seated game with a canonical PGN result and atomically update both player Elo ratings exactly once.',
    inputSchema: { id: gameId, result: gameResult },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id, result: finalResult }) =>
    domainResult(async () => ({ game: (await repository.finalizeGame(id, finalResult)) })));
  return server;
}
