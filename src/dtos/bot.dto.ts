import { getRatings } from '../chess/types/gameMode.types';
export function getPublicBotDTO(bot: any) {
    const ratings = getRatings(bot.ratings);
    return {
        id: bot._id,
        isBot: true,
        name: bot.name,
        description: bot.description,
        avatarURL: bot.avatarURL,
        avatarFrameURL: bot.avatarFrameURL,
        userIcons: bot.userIcons,
        profileBackground: bot.profileBackground,
        profileSong: bot.profileSong,
        elo: ratings.rapid,
        ratings,
    };
}

export function getPrivateBotDTO(bot: any) {
    const ratings = getRatings(bot.ratings);
    return {
        id: bot._id,
        isBot: true,
        botType: bot.botType,
        linkedUserId: bot.linkedUserId,
        name: bot.name,
        description: bot.description,
        avatarURL: bot.avatarURL,
        avatarFrameURL: bot.avatarFrameURL,
        userIcons: bot.userIcons,
        profileBackground: bot.profileBackground,
        profileSong: bot.profileSong,
        elo: ratings.rapid,
        ratings,
        engine: bot.engine,
        skillLevel: bot.skillLevel,
        pgnFiles: bot.pgnFiles,
        status: bot.status,
    };
}