import { ratingsSchema } from './ratings.schema';
import mongoose from 'mongoose';
import { LOGIN_PATTERN } from '../utils/login';
import { isAppearanceId, normalizeMenuBackground } from '../utils/appearance';
import {
    ANNOTATION_CLEAR_MODES,
    ANNOTATION_STYLES,
    DEFAULT_ANNOTATION_CLEAR_MODE,
    DEFAULT_ANNOTATION_STYLE,
    DEFAULT_PIECE_DISPLAY_MODE,
    DEFAULT_SQUARE_HOVER_MODE,
    PIECE_DISPLAY_MODES,
    SQUARE_HOVER_MODES,
    DEFAULT_PREMOVE_MODE,
    PREMOVE_MODES,
} from '../utils/gameplay';

const userIconSchema = new mongoose.Schema({
    title: String,
    iconURL: String,
}, { _id: false });

const profileBackgroundSchema = new mongoose.Schema({
    type: {
        type: String,
        enum: ['image', 'video'],
        required: true,
    },
    url: {
        type: String,
        required: true,
    },
}, { _id: false });

const profileSongSchema = new mongoose.Schema({
    songName: {
        type: String,
        required: true,
    },
    songAuthor: {
        type: String,
        required: true,
    },
    songURL: {
        type: String,
        required: true,
    },
    songAvatarURL: {
        type: String,
        required: true,
    },
}, { _id: false });

const userSchema = new mongoose.Schema({
    avatarURL: {
        type: String,
        default: '',
    },

    avatarFrameURL: {
        type: String,
        default: '',
    },

    unlockedFrames: {
        type: [String],
        default: [],
    },

    unlockedProfileBackgrounds: {
        type: [profileBackgroundSchema],
        default: [],
    },

    unlockedProfileSongs: {
        type: [profileSongSchema],
        default: [],
    },

    profileSong: {
        type: profileSongSchema,
        default: null,
    },

    description: {
        type: String,
        default: '',
        maxlength: 1000,
    },

    name: {
        type: String,
        required: true,
        trim: true,
        minlength: 1,
        maxlength: 24,
    },

    login: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        lowercase: true,
        match: LOGIN_PATTERN,
    },

    password: {
        type: String,
        required: true,
    },

    ratings: { type: ratingsSchema, default: () => ({}) },

    elo: {
        type: Number,
        default: 1000,
        min: 0,
    },

    role: {
        type: String,
        enum: ['user', 'admin'],
        default: 'user',
    },

    userIcons: {
        type: [userIconSchema],
        default: [],
    },

    profileBackground: {
        type: profileBackgroundSchema,
        default: null,
    },

    boardTheme: {
        type: String,
        required: true,
        validate: isAppearanceId,
        default: 'water',
    },

    pieceSet: {
        type: String,
        required: true,
        validate: isAppearanceId,
        default: 'default',
    },

    menuBackground: {
        type: String,
        required: true,
        validate: isAppearanceId,
        set: normalizeMenuBackground,
        default: 'default',
    },

    pieceDisplayMode: {
        type: String,
        enum: PIECE_DISPLAY_MODES,
        required: true,
        default: DEFAULT_PIECE_DISPLAY_MODE,
    },

    annotationClearMode: {
        type: String,
        enum: ANNOTATION_CLEAR_MODES,
        required: true,
        default: DEFAULT_ANNOTATION_CLEAR_MODE,
    },

    annotationStyle: {
        type: String,
        enum: ANNOTATION_STYLES,
        required: true,
        default: DEFAULT_ANNOTATION_STYLE,
    },

    premoveMode: {
        type: String,
        enum: PREMOVE_MODES,
        required: true,
        default: DEFAULT_PREMOVE_MODE,
    },

    squareHoverMode: {
        type: String,
        enum: SQUARE_HOVER_MODES,
        required: true,
        default: DEFAULT_SQUARE_HOVER_MODE,
    },
}, {
    timestamps: true,
});

// Existing accounts may still use the old name for queued premoves.
userSchema.pre('init', function (data) {
    if (data.premoveMode === 'multiple') data.premoveMode = 'unlimited';
});

userSchema.pre('validate', function () {
    this.menuBackground = normalizeMenuBackground(this.menuBackground);
});

export const UserModel = mongoose.model('User', userSchema);
