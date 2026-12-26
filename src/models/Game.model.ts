import { isValidSkillLevel } from '../engines/engineConfig';
import mongoose from 'mongoose';
import { GAME_MODES, isPgnTimeControl } from '../chess/types/gameMode.types';

const gamePlayerSchema = new mongoose.Schema({
    playerType: {
        type: String,
        enum: ['user', 'bot'],
        required: true,
    },

    playerId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
    },

    name: String,

    elo: Number,

    avatarURL: String,

    avatarFrameURL: String,

    userIcons: {
        type: [
            {
                title: String,
                iconURL: String,
            }
        ],
        default: [],
    },

    engine: {
        type: String,
        enum: ['stockfish', 'komodo', 'dragon', 'reckless', null],
        default: null,
    },

    skillLevel: {
        type: Number,
        default: null,
        validate: {
            validator: function (this: any, value: number | null) {
                if (value === null || this.engine === null) return true;
                return isValidSkillLevel(this.engine, value);
            },
            message: (props: any) => `skillLevel ${props.value} недопустим для этого движка`,
        },
    },
}, { _id: false });

const pieceSchema = new mongoose.Schema({
    id: String,
    piece: String,
    square: String,
    hasMoved: {
        type: Boolean,
        default: false,
    },
}, { _id: false });

const lastMoveSchema = new mongoose.Schema({
    piece: String,
    from: String,
    to: String,
}, { _id: false });

const clockSchema = new mongoose.Schema({
    whiteMs: { type: Number, required: true },
    blackMs: { type: Number, required: true },
    deadlineAt: { type: Date, required: true },
}, { _id: false });

const gameSchema = new mongoose.Schema({
    // Internal scheduler state is excluded from API reads and socket payloads.
    botLeaseToken: { type: String, select: false },
    botLeaseUntil: { type: Date, select: false },
    botRetryAt: { type: Date, select: false },
    botAttempts: { type: Number, select: false },
    mode: { type: String, enum: GAME_MODES },
    timeControl: { type: String, validate: isPgnTimeControl },
    clock: { type: clockSchema },
    white: {
        type: gamePlayerSchema,
        required: true,
    },

    black: {
        type: gamePlayerSchema,
        required: true,
    },

    currentTurn: {
        type: String,
        enum: ['white', 'black'],
        default: 'white',
    },

    moves: {
        type: Array,
        default: [],
    },

    pieces: {
        type: [pieceSchema],
        default: [],
    },

    lastMove: {
        type: lastMoveSchema,
        default: null,
    },

    halfmoveClock: {
        type: Number,
        default: 0,
    },

    fullmoveNumber: {
        type: Number,
        default: 1,
    },

    positionHistory: {
        type: [String],
        default: [],
    },

    status: {
        type: String,
        enum: ['active', 'finished'],
        default: 'active',
    },

    winner: {
        type: String,
        enum: ['white', 'black', 'draw', null],
        default: null,
    },

    finishedReason: {
        type: String,
        default: '',
    },

    finishedAt: {
        type: Date,
        default: null,
    },
}, {
    timestamps: true,
    optimisticConcurrency: true,
});

gameSchema.index({ status: 1, botRetryAt: 1, updatedAt: 1 });
gameSchema.index({ status: 1, 'clock.deadlineAt': 1 });

gameSchema.index({ 'white.playerId': 1, 'white.playerType': 1, status: 1 });
gameSchema.index({ 'black.playerId': 1, 'black.playerType': 1, status: 1 });

export const GameModel = mongoose.model('Game', gameSchema);

export type GameDocument = InstanceType<typeof GameModel>;
