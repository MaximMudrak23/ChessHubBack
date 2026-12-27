import type { ClientSession } from 'mongoose';
import { GameSettingsModel } from '../models/GameSettings.model';

const settingsId = 'global';

export async function getGameSettings(session?: ClientSession) {
    const settings = await GameSettingsModel.findById(settingsId, { unratedGames: 1 }, { session }).lean();
    return { unratedGames: settings?.unratedGames ?? false };
}

export async function setUnratedGames(unratedGames: boolean) {
    await GameSettingsModel.updateOne({ _id: settingsId }, { $set: { unratedGames } }, { upsert: true });
    return { unratedGames };
}
