import { isObjectIdOrHexString } from 'mongoose';
import type { GameDocument } from '../models/Game.model';
import { UserModel } from '../models/User.model';
import { BotModel } from '../models/Bot.model';
import { serializeGame } from '../chess/gameClock';

export type PlayerAvatar = { avatarURL: string | null; avatarFrameURL: string | null };
type AvatarOwner = { playerType?: string; playerId?: unknown };
export const emptyAvatar: PlayerAvatar = { avatarURL: null, avatarFrameURL: null };

function avatarKey(player: AvatarOwner) {
    return `${player.playerType === 'bot' ? 'bot' : 'user'}:${String(player.playerId)}`;
}

export async function readPlayerAvatars(players: AvatarOwner[]) {
    const users = new Set<string>();
    const bots = new Set<string>();
    for (const player of players) {
        if (isObjectIdOrHexString(player.playerId)) {
            (player.playerType === 'bot' ? bots : users).add(String(player.playerId));
        }
    }

    const projection = { avatarURL: 1, avatarFrameURL: 1 };
    const [userAvatars, botAvatars] = await Promise.all([
        users.size ? UserModel.find({ _id: { $in: [...users] } }, projection).lean() : [],
        bots.size ? BotModel.find({ _id: { $in: [...bots] } }, projection).lean() : [],
    ]);
    const result = new Map<string, PlayerAvatar>();
    for (const [playerType, records] of [['user', userAvatars], ['bot', botAvatars]] as const) {
        for (const record of records) {
            result.set(avatarKey({ playerType, playerId: record._id }), {
                avatarURL: record.avatarURL || null,
                avatarFrameURL: record.avatarFrameURL || null,
            });
        }
    }
    return (player: AvatarOwner) => result.get(avatarKey(player)) ?? emptyAvatar;
}

export async function gameWithCurrentAvatars(game: GameDocument) {
    const avatar = await readPlayerAvatars([game.white, game.black]);
    const data = serializeGame(game);
    return {
        ...data,
        avatarsCurrent: true,
        white: { ...data.white, ...avatar(game.white) },
        black: { ...data.black, ...avatar(game.black) },
    };
}
