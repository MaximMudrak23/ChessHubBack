import { Schema } from 'mongoose';
import { INITIAL_GAME_RATING } from '../chess/types/gameMode.types';

export const ratingsSchema = new Schema({
    bullet: { type: Number, required: true, default: INITIAL_GAME_RATING },
    blitz: { type: Number, required: true, default: INITIAL_GAME_RATING },
    rapid: { type: Number, required: true, default: INITIAL_GAME_RATING },
}, { _id: false });
