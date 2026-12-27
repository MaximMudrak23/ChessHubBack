import mongoose from 'mongoose';

const gameSettingsSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    unratedGames: { type: Boolean, required: true },
}, { versionKey: false });

export const GameSettingsModel = mongoose.model('GameSettings', gameSettingsSchema);
