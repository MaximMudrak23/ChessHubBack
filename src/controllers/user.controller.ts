import { Response } from 'express';
import { AuthRequest } from '../middleware/auth.middleware';
import { userService } from '../services/user.service';
import { isAppearanceId } from '../utils/appearance';
import {
    isAnnotationClearMode,
    isAnnotationStyle,
    isPieceDisplayMode,
    isSquareHoverMode,
    isPremoveMode,
    type GameplaySettings,
} from '../utils/gameplay';

export async function updateGameplay(req: AuthRequest, res: Response) {
    try {
        const existingUserID = req.userId;
        if (!existingUserID) return res.status(401).json({ message: 'Unauthorized' });

        const { pieceDisplayMode, annotationClearMode, annotationStyle, squareHoverMode, premoveMode } = req.body ?? {};
        if (
            pieceDisplayMode === undefined &&
            annotationClearMode === undefined &&
            annotationStyle === undefined &&
            premoveMode === undefined &&
            squareHoverMode === undefined
        ) {
            return res.status(400).json({ message: 'At least one gameplay setting is required' });
        }

        const settings: Partial<GameplaySettings> = {};
        if (pieceDisplayMode !== undefined) {
            if (!isPieceDisplayMode(pieceDisplayMode)) {
                return res.status(400).json({ message: 'pieceDisplayMode must be missing-pieces or net-difference' });
            }
            settings.pieceDisplayMode = pieceDisplayMode;
        }
        if (annotationClearMode !== undefined) {
            if (!isAnnotationClearMode(annotationClearMode)) {
                return res.status(400).json({ message: 'annotationClearMode must be outside-click or clicks-and-moves' });
            }
            settings.annotationClearMode = annotationClearMode;
        }
        if (annotationStyle !== undefined) {
            if (!isAnnotationStyle(annotationStyle)) {
                return res.status(400).json({ message: 'annotationStyle must be chess-com or lichess' });
            }
            settings.annotationStyle = annotationStyle;
        }
        if (premoveMode !== undefined) {
            if (!isPremoveMode(premoveMode)) {
                return res.status(400).json({ message: 'premoveMode must be off, single or unlimited' });
            }
            settings.premoveMode = premoveMode;
        }
        if (squareHoverMode !== undefined) {
            if (!isSquareHoverMode(squareHoverMode)) {
                return res.status(400).json({ message: 'squareHoverMode must be always, while-dragging or off' });
            }
            settings.squareHoverMode = squareHoverMode;
        }

        const user = await userService.updateGameplay(existingUserID, settings);
        return res.status(200).json({ user });
    } catch (error: any) {
        console.log('UPDATE GAMEPLAY ERROR:', error);

        if (error.message === 'USER NOT FOUND') {
            return res.status(404).json({ message: 'User not found' });
        }

        return res.status(500).json({ message: 'Server error' });
    }
}

export async function updateAppearance(req: AuthRequest, res: Response) {
    try {
        const existingUserID = req.userId;
        if (!existingUserID) return res.status(401).json({ message: 'Unauthorized' });

        const { boardTheme, pieceSet, menuBackground } = req.body ?? {};
        if (!isAppearanceId(boardTheme) || !isAppearanceId(pieceSet) || !isAppearanceId(menuBackground)) {
            return res.status(400).json({ message: 'Appearance IDs must contain 1–64 letters, digits, hyphens or underscores and start with a letter or digit' });
        }

        const updatedUser = await userService.updateAppearance(existingUserID, {
            boardTheme, pieceSet, menuBackground,
        });

        return res.status(200).json({ message: 'Appearance updated', user: updatedUser });
    } catch (error: any) {
        console.log('UPDATE APPEARANCE ERROR:', error);

        if (error.message === 'USER NOT FOUND') {
            return res.status(404).json({ message: 'User not found' });
        }

        return res.status(500).json({ message: 'Server error' });
    }
}

export async function updateProfile(req: AuthRequest, res: Response) {
    try {
        const { name, description } = req.body;
        const existingUserID = req.userId;

        if (!existingUserID) return res.status(401).json({ message: 'Unauthorized' });

        if (typeof name !== 'string') return res.status(400).json({ message: 'Name must be a string' });
        if (typeof description !== 'string') return res.status(400).json({ message: 'Description must be a string' });
        
        const trimmedName = name?.trim();
        const trimmedDescription = description?.trim();
        
        if (!trimmedName) return res.status(400).json({ message: 'Name is required' });

        if (trimmedName.length < 1 || trimmedName.length > 24) return res.status(400).json({ message: 'Name must be between 1 and 24 characters' });
        if (trimmedDescription.length > 300) return res.status(400).json({ message: 'Description max length is 300 characters' });

        const updatedUser = await userService.updateProfile(existingUserID, trimmedName, trimmedDescription);

        return res.status(200).json({
            message: 'Profile updated',
            user: updatedUser,
        });
    } catch (error: any) {
        console.log('UPDATE PROFILE ERROR:', error);

        if (error.message === 'USER NOT FOUND') {
            return res.status(404).json({ message: 'User not found' });
        }

        return res.status(500).json({ message: 'Server error' });
    }
}

export async function updateAvatar(req: AuthRequest, res: Response) {
    try {
        const { avatarFrameURL } = req.body ?? {};
        const existingUserID = req.userId;

        if (!existingUserID) return res.status(401).json({ message: 'Unauthorized' });

        if (!req.file && avatarFrameURL === undefined) return res.status(400).json({ message: 'Avatar data is missing' });

        if (avatarFrameURL !== undefined && typeof avatarFrameURL !== 'string') return res.status(400).json({ message: 'Avatar frame must be a string' });

        const updatedUser = await userService.updateAvatar(existingUserID, req.file?.buffer, avatarFrameURL);

        return res.status(200).json({
            message: 'Avatar updated',
            user: updatedUser,
        });
    } catch (error: any) {
        if (error.message === 'USER NOT FOUND') {
            return res.status(404).json({ message: 'User not found' });
        }

        if (error.message === 'FRAME NOT AVAILABLE') {
            return res.status(403).json({ message: 'Avatar frame is not available for this account' });
        }

        console.log('UPDATE AVATAR ERROR:', error);
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function updateBackground(req: AuthRequest, res: Response) {
    try {
        const { profileBackground } = req.body;
        const existingUserID = req.userId;

        if (!existingUserID) return res.status(401).json({ message: 'Unauthorized' });

        if (profileBackground !== null && profileBackground !== undefined) {
            if (typeof profileBackground !== 'object' || !profileBackground.type || !profileBackground.url) {
                return res.status(400).json({ message: 'Profile background type and url are required' });
            }

            if (!['image', 'video'].includes(profileBackground.type)) {
                return res.status(400).json({ message: 'Invalid background type' });
            }
        }

        const updatedUser = await userService.updateBackground(existingUserID, profileBackground);

        return res.status(200).json({
            message: 'Background updated',
            user: updatedUser,
        });
    } catch (error: any) {
        console.log('UPDATE BACKGROUND ERROR:', error);

        if (error.message === 'USER NOT FOUND') {
            return res.status(404).json({ message: 'User not found' });
        }

        return res.status(500).json({ message: 'Server error' });
    }
}

export async function updateSong(req: AuthRequest, res: Response) {
    try {
        const { profileSong } = req.body;
        const existingUserID = req.userId;

        if (!existingUserID) return res.status(401).json({ message: 'Unauthorized' });

        if (profileSong === undefined) return res.status(400).json({ message: 'Song data is missing' });

        if (profileSong !== null) {
            if (typeof profileSong !== 'object' || !profileSong.songName || !profileSong.songAuthor || !profileSong.songURL || !profileSong.songAvatarURL) {
                return res.status(400).json({ message: 'Song name, author, url and avatar are required' });
            }
        }

        const updatedUser = await userService.updateSong(existingUserID, profileSong);

        return res.status(200).json({
            message: 'Song updated',
            user: updatedUser,
        });
    } catch (error: any) {
        console.log('UPDATE SONG ERROR:', error);

        if (error.message === 'USER NOT FOUND') {
            return res.status(404).json({ message: 'User not found' });
        }

        return res.status(500).json({ message: 'Server error' });
    }
}
