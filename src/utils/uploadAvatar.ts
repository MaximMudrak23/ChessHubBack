import type { UploadApiOptions } from 'cloudinary';
import cloudinary from '../config/cloudinary';
import { avatarFolder, getAvatarPublicId } from '../services/avatarCleanup.service';

export function uploadAvatarToCloudinary(
    publicId: string,
    buffer: Buffer,
    allowedFormats?: UploadApiOptions['allowed_formats'],
    currentURL?: string,
): Promise<string> {
    const currentId = getAvatarPublicId(currentURL, publicId);
    return new Promise((resolve, reject) => {
        const uploadStream = cloudinary.uploader.upload_stream(
            {
                ...(currentId ? {} : { folder: avatarFolder }),
                public_id: currentId ?? publicId,
                overwrite: true,
                invalidate: true,
                backup: false,
                resource_type: 'image',
                allowed_formats: allowedFormats,
            },
            (error, result) => {
                if (error || !result) return reject(error ?? new Error('Avatar upload failed'));
                const url = result.secure_url;
                const currentVersion = Number(currentURL?.match(/\/v(\d+)\//)?.[1]);
                const currentEpoch = currentVersion >= 1e12 ? Math.floor(currentVersion / 1000) : currentVersion;
                // Two uploads in the same second can have the same default delivery URL.
                const freshURL = currentId && currentEpoch === result.version
                    ? url.replace(`/v${result.version}/`, `/v${Date.now()}/`)
                    : url;
                resolve(freshURL);
            },
        );

        uploadStream.end(buffer);
    });
}
