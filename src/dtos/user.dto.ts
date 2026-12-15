import { getRatings } from '../chess/types/gameMode.types';
import { normalizeMenuBackground } from '../utils/appearance';
import {
    DEFAULT_ANNOTATION_CLEAR_MODE,
    DEFAULT_ANNOTATION_STYLE,
    DEFAULT_PIECE_DISPLAY_MODE,
    DEFAULT_SQUARE_HOVER_MODE,
    DEFAULT_PREMOVE_MODE,
} from '../utils/gameplay';

export function getPublicUserDTO(user: any) {
    const ratings = getRatings(user.ratings);
    return {
        id: user._id,
        isBot: false,
        name: user.name,
        elo: ratings.rapid,
        ratings,
        userIcons: user.userIcons,
        description: user.description,
        avatarURL: user.avatarURL,
        avatarFrameURL: user.avatarFrameURL,
        profileBackground: user.profileBackground,
        profileSong: user.profileSong,
    };
}

export function getPrivateUserDTO(user: any) {
    const ratings = getRatings(user.ratings);
    return {
        id: user._id,
        isBot: false,
        name: user.name,
        email: user.email,
        elo: ratings.rapid,
        ratings,
        role: user.role,
        userIcons: user.userIcons,
        description: user.description,
        avatarURL: user.avatarURL,
        avatarFrameURL: user.avatarFrameURL,
        profileBackground: user.profileBackground,
        profileSong: user.profileSong,
        boardTheme: user.boardTheme ?? 'water',
        pieceSet: user.pieceSet ?? 'default',
        menuBackground: normalizeMenuBackground(user.menuBackground),
    };
}

export function getSelfUserDTO(user: any) {
    const ratings = getRatings(user.ratings);
    return {
        id: user._id,
        isBot: false,
        name: user.name,
        email: user.email,
        elo: ratings.rapid,
        ratings,
        role: user.role,
        userIcons: user.userIcons,
        description: user.description,
        avatarURL: user.avatarURL,
        avatarFrameURL: user.avatarFrameURL,
        unlockedFrames: user.unlockedFrames,
        unlockedProfileBackgrounds: user.unlockedProfileBackgrounds,
        unlockedProfileSongs: user.unlockedProfileSongs,
        profileBackground: user.profileBackground,
        profileSong: user.profileSong,
        boardTheme: user.boardTheme ?? 'water',
        pieceSet: user.pieceSet ?? 'default',
        menuBackground: normalizeMenuBackground(user.menuBackground),
        pieceDisplayMode: user.pieceDisplayMode ?? DEFAULT_PIECE_DISPLAY_MODE,
        annotationClearMode: user.annotationClearMode ?? DEFAULT_ANNOTATION_CLEAR_MODE,
        annotationStyle: user.annotationStyle ?? DEFAULT_ANNOTATION_STYLE,
        premoveMode: user.premoveMode ?? DEFAULT_PREMOVE_MODE,
        squareHoverMode: user.squareHoverMode ?? DEFAULT_SQUARE_HOVER_MODE,
    };
}
