import { Server } from 'socket.io';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { getClientOrigin } from '../config/session';
import { findActiveSession } from '../services/session.service';
import { getSessionId } from '../utils/sessionCookie';
import { cancelPremoves } from '../services/premove.service';
import { gameService } from '../services/game.service';
import { getMatchmakingCounts } from '../services/matchmakingCounts';

const matchmakingCountsRoom = 'matchmaking:counts';
const avatarUpdatesRoom = 'players:avatar-updates';

export function publishPlayerAvatar(
    playerType: 'user' | 'bot', playerId: string, avatarURL?: string | null, avatarFrameURL?: string | null,
) {
    io?.to(avatarUpdatesRoom).emit('player:avatar:update', {
        playerType, playerId, avatarURL: avatarURL || null, avatarFrameURL: avatarFrameURL || null,
    });
}
let publishingCounts = false;
let countsChanged = false;

let io: Server | null = null;

export function getPlayerRoom(playerId: string) {
    return `player:${playerId}`;
}

function presenceRoom(playerId: string) {
    return `presence:${playerId}`;
}

export function isUserOnline(userId: string) {
    return io?.sockets.adapter.rooms.has(getUserRoom(userId)) ?? false;
}

export function publishPresence(playerId: string, online: boolean) {
    io?.to(presenceRoom(playerId)).emit('player:presence:update', { playerId, online });
}

export function getMatchmakingRoom(userId: string) {
    return `matchmaking:${userId}`;
}

export function getUserRoom(userId: string) {
    return `user:${userId}`;
}

function parseId(value: unknown): string | null {
    return typeof value === 'string' && /^[a-f\d]{24}$/i.test(value)
        ? value.toLowerCase() : null;
}

function sessionRoom(id: string) {
    return `session:${id}`;
}

function sessionUpdatesRoom(userId: string) {
    return `sessions:updates:${userId}`;
}

export function publishSessionChange(userId: string) {
    io?.to(sessionUpdatesRoom(userId)).emit('sessions:changed');
}

export function disconnectSession(id: string) {
    io?.in(sessionRoom(id)).disconnectSockets(true);
}

export function disconnectUserSessions(userId: string) {
    io?.in(getUserRoom(userId)).disconnectSockets(true);
}

export function initSocket(server: HttpServer, clientOrigin = getClientOrigin()) {
    io = new Server(server, {
        cors: { origin: clientOrigin, credentials: true },
    });

    io.engine.use((req: IncomingMessage, _: ServerResponse, next: (error?: Error) => void) => {
        const { origin, cookie, 'sec-fetch-site': site } = req.headers;
        // Same-origin browser polling GETs may omit Origin. Native guests can still spectate.
        if (origin === clientOrigin || (!origin && (site === 'same-origin' || (!site && !cookie)))) {
            next();
        } else {
            next(new Error('Invalid origin'));
        }
    });

    console.log('SOCKET IO INITIALIZED');

    io.use(async (socket, next) => {
        const claimedUserId = socket.handshake.auth?.userId;
        if (socket.handshake.auth?.token !== undefined) return next(new Error('Unauthorized'));
        const id = getSessionId(socket.request.headers.cookie);
        if (!id) return next(claimedUserId === undefined ? undefined : new Error('Unauthorized'));

        try {
            const session = await findActiveSession(id);
            if (!session || (claimedUserId !== undefined && claimedUserId !== String(session.userId))) {
                return next(new Error('Unauthorized'));
            }
            socket.data.userId = String(session.userId);
            socket.data.expiresAt = session.expiresAt.getTime();
            socket.data.sessionId = session._id;
            next();
        } catch {
            next(new Error('Session check unavailable'));
        }
    });

    io.on('connection', (socket) => {
        console.log('SOCKET CONNECTED:', socket.id);
        const userId: string | undefined = socket.data.userId;
        const expiresAt: number | undefined = socket.data.expiresAt;
        let expiryTimer: ReturnType<typeof setTimeout> | undefined;

        socket.on('disconnect', () => {
            clearTimeout(expiryTimer);
            if (userId) {
                cancelPremoves(userId, socket.id);
                if (!isUserOnline(userId)) publishPresence(userId, false);
            }
            console.log('SOCKET DISCONNECTED:', socket.id);
        });

        function expireSession() {
            if (expiresAt === undefined) return;
            const remaining = expiresAt - Date.now();
            if (remaining <= 0) {
                socket.disconnect(true);
                return;
            }
            expiryTimer = setTimeout(expireSession, Math.min(remaining, 2 ** 31 - 1));
            expiryTimer.unref();
        }

        if (userId) {
            expireSession();
            if (!socket.connected) return;
            const id: string = socket.data.sessionId;
            const firstConnection = !isUserOnline(userId);
            socket.join([getUserRoom(userId), sessionRoom(id), avatarUpdatesRoom]);
            if (firstConnection) publishPresence(userId, true);
            // Cover revocation racing the handshake, before the socket was in the session room.
            void findActiveSession(id).then(session => {
                if (!session) socket.disconnect(true);
            }).catch(() => socket.disconnect(true));
        }

        function handleRoomEvent(
            event: string,
            roomForId: (id: string) => string,
            action: 'join' | 'leave',
            ownerOnly = false,
        ) {
            socket.on(event, (value: unknown) => {
                const id = parseId(value);
                if (!id) return;
                if (ownerOnly && (!userId || id !== userId
                    || (expiresAt !== undefined && expiresAt <= Date.now()))) return;

                const room = roomForId(id);
                if (action === 'join') socket.join(room);
                else socket.leave(room);
            });
        }

        if (userId) {
            handleRoomEvent('player:presence:watch', presenceRoom, 'join');
            handleRoomEvent('player:presence:unwatch', presenceRoom, 'leave');
        }

        socket.on('matchmaking:counts:watch', async () => {
            if (!userId || socket.rooms.has(matchmakingCountsRoom)) return;
            await socket.join(matchmakingCountsRoom);
            void publishMatchmakingCounts();
        });
        socket.on('matchmaking:counts:unwatch', () => socket.leave(matchmakingCountsRoom));

        socket.on('sessions:watch', async (acknowledge: unknown) => {
            if (!userId || expiresAt === undefined || expiresAt <= Date.now()) return;
            await socket.join(sessionUpdatesRoom(userId));
            if (typeof acknowledge === 'function') acknowledge();
        });
        socket.on('sessions:unwatch', () => {
            if (userId) void socket.leave(sessionUpdatesRoom(userId));
        });

        socket.on('game:premoves', async (data, acknowledge) => {
            const gameId = parseId(data?.gameId);
            if (!userId || !gameId) {
                if (typeof acknowledge === 'function') acknowledge(false, 'rejected');
                return;
            }
            const isCurrent = () => socket.connected && socket.rooms.has(gameId) &&
                (expiresAt === undefined || expiresAt > Date.now());
            const status = await gameService.queuePremoves(userId, socket.id, gameId, data.version, data.moves, isCurrent)
                .catch(() => 'rejected' as const);
            if (typeof acknowledge === 'function') acknowledge(status !== 'rejected', status);
        });
        socket.on('game:leave', value => {
            const gameId = parseId(value);
            if (userId && gameId) cancelPremoves(userId, socket.id, gameId);
        });

        handleRoomEvent('game:join', id => id, 'join');
        handleRoomEvent('game:leave', id => id, 'leave');
        handleRoomEvent('player:watch', getPlayerRoom, 'join');
        handleRoomEvent('player:unwatch', getPlayerRoom, 'leave');
        handleRoomEvent('matchmaking:join', getMatchmakingRoom, 'join', true);
        handleRoomEvent('matchmaking:leave', getMatchmakingRoom, 'leave', true);
    });

    return io;
}

export async function publishMatchmakingCounts() {
    const server = io;
    if (!server?.sockets.adapter.rooms.has(matchmakingCountsRoom)) return;

    countsChanged = true;
    if (publishingCounts) return;
    publishingCounts = true;

    try {
        do {
            countsChanged = false;
            const counts = await getMatchmakingCounts();
            server.to(matchmakingCountsRoom).emit('matchmaking:counts:update', counts);
        } while (countsChanged && server.sockets.adapter.rooms.has(matchmakingCountsRoom));
    } catch (error) {
        console.error('MATCHMAKING COUNTS ERROR:', error);
    } finally {
        publishingCounts = false;
    }
}

export function getIO() {
    if (!io) {
        throw new Error('Socket.io is not initialized');
    }

    return io;
}
