import crypto from 'node:crypto'
import mongoose from 'mongoose';
import { SessionModel } from '../models/Session.model';
import { UserModel } from '../models/User.model'
import { BotModel } from '../models/Bot.model'
import { KeyModel } from '../models/Key.model';
import { MatchTicketModel } from '../models/MatchTicket.model';
import { getPrivateUserDTO } from '../dtos/user.dto';
import { getPrivateBotDTO } from '../dtos/bot.dto';
import { botQueueService } from './botQueue.service';
import { GameModel } from '../models/Game.model';
import { disconnectUserSessions, publishMatchmakingCounts, publishPlayerAvatar, publishPresence } from '../socket/socket';
import { avatarCleanupService, enqueueAvatarCleanup, getAvatarPublicId } from './avatarCleanup.service';
import { uploadAvatarToCloudinary } from '../utils/uploadAvatar';

type EngineType = 'stockfish' | 'komodo' | 'dragon' | 'reckless';

class AdminService {
    // Users Tools
    async getAllUsers() {
        const existingUsers = await UserModel.find().sort({ createdAt: -1 });
        return existingUsers.map(getPrivateUserDTO);
    }

    async deleteUser(userID: string) {
        const { user, deletedCount } = await mongoose.connection.transaction(async session => {
            const user = await UserModel.findByIdAndDelete(userID, { session });
            if (!user) throw new Error('USER NOT FOUND');
            await enqueueAvatarCleanup(getAvatarPublicId(user.avatarURL, String(user._id)), true, session);
            await SessionModel.deleteMany({ userId: user._id }, { session });
            const { deletedCount } = await MatchTicketModel.deleteMany({ ownerType: 'user', ownerId: user._id }, { session });
            return { user, deletedCount };
        });
        disconnectUserSessions(String(user._id));
        publishPlayerAvatar('user', String(user._id));
        if (deletedCount > 0) void publishMatchmakingCounts();
        void avatarCleanupService.tick();
        return true;
    }

    // Bots tools
    async getAllBots() {
        const existingBots = await BotModel.find().sort({ createdAt: -1 });
        return existingBots.map(bot => getPrivateBotDTO(bot));
    }

    async createBot(name: string, engine: EngineType, skillLevel: number, fileBuffer?: Buffer) {
        const newBot = new BotModel({
            name: name.trim(),
            botType: 'classic',
            engine,
            skillLevel,
        });

        await newBot.validate();

        if (fileBuffer) {
            newBot.avatarURL = await uploadAvatarToCloudinary(
                `bots/${newBot._id}`,
                fileBuffer,
                ['jpg', 'jpeg', 'png', 'webp', 'gif'],
            );
        }

        try {
            await newBot.save();
        } catch (error) {
            await enqueueAvatarCleanup(getAvatarPublicId(newBot.avatarURL, `bots/${newBot._id}`), true);
            throw error;
        }
        botQueueService.scheduleBotSearch(newBot._id.toString());
        return getPrivateBotDTO(newBot);
    }

    async updateBot(botID: string, name?: string, fileBuffer?: Buffer) {
        const existingBot = await BotModel.findById(botID);
        if (!existingBot) throw new Error('BOT NOT FOUND');

        if (name !== undefined) existingBot.name = name.trim();

        await existingBot.validate();

        if (fileBuffer) {
            existingBot.avatarURL = await uploadAvatarToCloudinary(
                `bots/${existingBot._id}`,
                fileBuffer,
                ['jpg', 'jpeg', 'png', 'webp', 'gif'],
                existingBot.avatarURL,
            );
        }

        try {
            await existingBot.save();
        } catch (error) {
            if (fileBuffer) await enqueueAvatarCleanup(getAvatarPublicId(existingBot.avatarURL, `bots/${existingBot._id}`), true);
            throw error;
        }
        if (fileBuffer) {
            publishPlayerAvatar('bot', String(existingBot._id), existingBot.avatarURL, existingBot.avatarFrameURL);
        }
        return getPrivateBotDTO(existingBot);
    }

    async deleteBot(botID: string) {
        const { bot, deletedCount } = await mongoose.connection.transaction(async session => {
            // Write the bot document in the same transaction as the active game check.
            // This conflicts with a match starting concurrently for this bot.
            const bot = await BotModel.findByIdAndDelete(botID, { session });
            if (!bot) throw new Error('BOT NOT FOUND');
            const activeGame = await GameModel.exists({
                status: 'active',
                $or: [
                    { 'white.playerType': 'bot', 'white.playerId': bot._id },
                    { 'black.playerType': 'bot', 'black.playerId': bot._id },
                ],
            }).session(session);
            if (activeGame) throw new Error('BOT HAS ACTIVE GAME');
            await enqueueAvatarCleanup(getAvatarPublicId(bot.avatarURL, `bots/${bot._id}`), true, session);
            const tickets = await MatchTicketModel.deleteMany({ ownerType: 'bot', ownerId: bot._id }, { session });
            return { bot, deletedCount: tickets.deletedCount };
        });

        const id = String(bot._id);
        publishPresence(id, false);
        publishPlayerAvatar('bot', id);
        if (deletedCount > 0) void publishMatchmakingCounts();
        void avatarCleanupService.tick();
        return true;
    }

    async disableBot(botID: string) {
        const existingBot = await BotModel.findById(botID);
        
        if (!existingBot) throw new Error('BOT NOT FOUND');
        if (existingBot.status === 'disabled') throw new Error('BOT ALREADY DISABLED');

        existingBot.status = 'disabled';
        await existingBot.save();
        publishPresence(String(existingBot._id), false);
        const { deletedCount } = await MatchTicketModel.deleteMany({ ownerType: 'bot', ownerId: existingBot._id });
        if (deletedCount > 0) void publishMatchmakingCounts();
        return getPrivateBotDTO(existingBot);
    }

    async activateBot(botID: string) {
        const existingBot = await BotModel.findById(botID);
        
        if (!existingBot) throw new Error('BOT NOT FOUND');
        if (existingBot.status !== 'disabled') throw new Error('BOT NOT DISABLED');

        existingBot.status = 'idle';
        await existingBot.save();
        publishPresence(String(existingBot._id), true);

        botQueueService.scheduleBotSearch(existingBot._id.toString());
        return getPrivateBotDTO(existingBot);
    }

    // Keys Tools
    private generateKey(): string {
        return crypto
            .randomBytes(8)
            .toString('hex')
            .toUpperCase()
            .match(/.{1,4}/g)
            ?.join('-') || '';
    }

    async getAllKeys() {
        return await KeyModel.find().sort({ createdAt: -1 });
    }

    async createKey() {
        const code = this.generateKey();
        return await KeyModel.create({ code });
    }

    async deleteKey(keyID: string) {
        const existingKey = await KeyModel.findByIdAndDelete(keyID);
        if (!existingKey) throw new Error('KEY NOT FOUND');
        return true;
    }
}

export const adminService = new AdminService();
