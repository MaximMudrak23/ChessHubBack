import { UserModel } from "../models/User.model";
import { getSelfUserDTO } from "../dtos/user.dto";
import { uploadAvatarToCloudinary } from '../utils/uploadAvatar';
import { enqueueAvatarCleanup, getAvatarPublicId } from './avatarCleanup.service';
import { publishPlayerAvatar } from '../socket/socket';
import type { Appearance } from '../utils/appearance';
import { cancelPremoves } from './premove.service';
import type { GameplaySettings } from '../utils/gameplay';

class UserService {
    async updateGameplay(userID: string, settings: Partial<GameplaySettings>) {
        const updatedUser = await UserModel.findByIdAndUpdate(
            userID,
            { $set: settings },
            { returnDocument: 'after', runValidators: true },
        );
        if (!updatedUser) throw new Error('USER NOT FOUND');

        if (settings.premoveMode !== undefined) cancelPremoves(userID);
        return getSelfUserDTO(updatedUser);
    }

    async updateAppearance(userID: string, appearance: Appearance) {
        const { boardTheme, pieceSet, menuBackground } = appearance;
        const updatedUser = await UserModel.findByIdAndUpdate(
            userID,
            { $set: { boardTheme, pieceSet, menuBackground } },
            { returnDocument: 'after', runValidators: true },
        );
        if (!updatedUser) throw new Error('USER NOT FOUND');
        return getSelfUserDTO(updatedUser);
    }

    async getUserService(userID: string) {
        const existingUser = await UserModel.findById(userID);
        if (!existingUser) throw new Error('USER NOT FOUND');
        return getSelfUserDTO(existingUser);
    }

    async updateProfile(userID: string, name: string, description?: string) {
        const existingUser = await UserModel.findById(userID);
        if (!existingUser) throw new Error('USER NOT FOUND');

        if (name) existingUser.name = name;
        if (description || description === '') existingUser.description = description;

        await existingUser.save();
        return getSelfUserDTO(existingUser);
    }

    async updateAvatar(userID: string, fileBuffer?: Buffer, avatarFrameURL?: string) {
        const existingUser = await UserModel.findById(userID);
        if (!existingUser) throw new Error('USER NOT FOUND');

        const frameChanged = avatarFrameURL !== undefined && avatarFrameURL !== (existingUser.avatarFrameURL ?? '');
        if (frameChanged) {
            const unlockedFrames = existingUser.unlockedFrames;
            if (!unlockedFrames?.length || (avatarFrameURL !== '' && !unlockedFrames.includes(avatarFrameURL))) {
                throw new Error('FRAME NOT AVAILABLE');
            }
        }

        if (!fileBuffer && !frameChanged) return getSelfUserDTO(existingUser);

        if (fileBuffer) {
            const avatarURL = await uploadAvatarToCloudinary(userID, fileBuffer, undefined, existingUser.avatarURL);
            existingUser.avatarURL = avatarURL;
        }

        if (frameChanged) existingUser.avatarFrameURL = avatarFrameURL;

        try {
            await existingUser.save();
        } catch (error) {
            if (fileBuffer) await enqueueAvatarCleanup(getAvatarPublicId(existingUser.avatarURL, userID), true);
            throw error;
        }
        publishPlayerAvatar('user', userID, existingUser.avatarURL, existingUser.avatarFrameURL);
        return getSelfUserDTO(existingUser);
    }

    async updateBackground(userID: string, profileBackground: any) {
        const existingUser = await UserModel.findById(userID);
        if (!existingUser) throw new Error('USER NOT FOUND');

        existingUser.profileBackground = profileBackground ?? null;

        await existingUser.save();
        return getSelfUserDTO(existingUser);
    }

    async updateSong(userID: string, profileSong: any) {
        const existingUser = await UserModel.findById(userID);
        if (!existingUser) throw new Error('USER NOT FOUND');

        existingUser.profileSong = profileSong;

        await existingUser.save();
        return getSelfUserDTO(existingUser);
    }
}

export const userService = new UserService();
