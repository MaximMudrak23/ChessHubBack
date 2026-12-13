import mongoose from 'mongoose';
import { DEFAULT_GAME_MODE, GAME_MODES } from '../chess/types/gameMode.types';

const matchTicketSchema = new mongoose.Schema({
    ownerType: {
        type: String,
        enum: ['user', 'bot'],
        required: true,
    },

    ownerId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
    },

    mode: { type: String, enum: GAME_MODES, required: true, default: DEFAULT_GAME_MODE },

    elo: {
        type: Number,
        required: true,
    },

    status: {
        type: String,
        enum: ['searching', 'matched'],
        default: 'searching',
    },

    searchStartedAt: {
        type: Date,
        default: Date.now,
    },
}, {
    timestamps: true,
});

matchTicketSchema.index({ mode: 1, status: 1, elo: 1 });
matchTicketSchema.index({ ownerType: 1, ownerId: 1, status: 1, mode: 1 });

export const MatchTicketModel = mongoose.model('MatchTicket', matchTicketSchema);