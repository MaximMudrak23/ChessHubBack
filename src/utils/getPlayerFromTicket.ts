import type { MatchTicketModel } from '../models/MatchTicket.model';
import type { ClientSession } from 'mongoose';
import { UserModel } from "../models/User.model";
import { BotModel } from "../models/Bot.model";
import { getPlayerIconsDTO } from "../dtos/player.dto";

export async function getPlayerFromTicket(ticket: InstanceType<typeof MatchTicketModel>, session: ClientSession | null = null) {
    const entity = ticket.ownerType === 'user'
        ? await UserModel.findById(ticket.ownerId).session(session)
        : await BotModel.findById(ticket.ownerId).session(session);

    if (!entity) return null;

    return {
        playerType: ticket.ownerType as 'user' | 'bot',
        playerId: entity._id,
        name: entity.name,
        elo: ticket.elo,
        avatarURL: entity.avatarURL,
        avatarFrameURL: entity.avatarFrameURL,
        userIcons: getPlayerIconsDTO(entity),
        skillLevel: ticket.ownerType === 'bot' && 'skillLevel' in entity ? entity.skillLevel : null,
        engine: ticket.ownerType === 'bot' && 'engine' in entity ? entity.engine : null,
    };
}