import type { ClientSession } from 'mongoose';
import cloudinary from '../config/cloudinary';
import { AvatarCleanupModel } from '../models/AvatarCleanup.model';
import { BotModel } from '../models/Bot.model';
import { UserModel } from '../models/User.model';

export const avatarFolder = 'chesshub/avatars';
const publicIdPattern = /^(?:chesshub\/avatars\/)?(?:bots\/)?[a-f0-9]{24}$/;
const deliveryOptions = { resource_type: 'image', type: 'upload' } as const;

export function isManagedAvatarId(id: string) {
    return publicIdPattern.test(id);
}

export function getAvatarPublicId(url?: string | null, ownerKey?: string) {
    if (!url || !process.env.CLOUDINARY_CLOUD_NAME) return null;
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    const prefix = `/${process.env.CLOUDINARY_CLOUD_NAME}/image/upload/`;
    if (parsed.origin !== 'https://res.cloudinary.com' || !parsed.pathname.startsWith(prefix)) return null;
    const id = parsed.pathname.slice(prefix.length).replace(/^v\d+\//, '').replace(/\.[a-z0-9]+$/i, '');
    if (!isManagedAvatarId(id)) return null;
    if (ownerKey && id !== ownerKey && id !== `${avatarFolder}/${ownerKey}`) return null;
    return id;
}

function escapeRegex(text: string) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function isAvatarInUse(publicId: string) {
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    if (!cloud || !isManagedAvatarId(publicId)) throw new Error('Unrecognized avatar namespace');
    const prefix = escapeRegex(`https://res.cloudinary.com/${cloud}/image/upload/`);
    const url = new RegExp(`^${prefix}(v\\d+/)?${escapeRegex(publicId)}\\.[a-z0-9]+([?#].*)?$`, 'i');
    const [user, bot] = await Promise.all([
        UserModel.exists({ avatarURL: url }),
        BotModel.exists({ avatarURL: url }),
    ]);
    return Boolean(user || bot);
}

export async function enqueueAvatarCleanup(publicId: string | null, deleteAsset: boolean, session?: ClientSession) {
    if (!publicId || !isManagedAvatarId(publicId)) return;
    await AvatarCleanupModel.updateOne({ _id: publicId }, deleteAsset
        ? { $set: { deleteAsset: true }, $setOnInsert: { nextAttemptAt: new Date() } }
        : { $setOnInsert: { deleteAsset: false, nextAttemptAt: new Date() } },
    { upsert: true, session });
}

function notFound(error: unknown) {
    if (!error || typeof error !== 'object') return false;
    const details = 'error' in error ? error.error : error;
    return Boolean(details && typeof details === 'object' && 'http_code' in details && details.http_code === 404);
}

export async function readAvatarBackup(publicId: string) {
    try {
        const { asset_id: assetId, versions } = await cloudinary.api.resource(publicId, {
            ...deliveryOptions, versions: true,
        });
        if (typeof assetId !== 'string') throw new Error('Missing Cloudinary asset id');
        const versionIds = (versions ?? []).map((version: { version_id: string }) => version.version_id);
        return { assetId, versionIds };
    } catch (error) {
        if (notFound(error)) return undefined;
        throw error;
    }
}

type BackupAPI = typeof cloudinary.api & {
    delete_backed_up_assets(assetId: string, versionIds: string[]): Promise<unknown>;
};

export class AvatarCleanupService {
    private running = false;

    start() {
        const timer = setInterval(() => { void this.tick(); }, 30_000);
        timer.unref();
        void this.tick();
    }

    async tick() {
        if (this.running) return;
        this.running = true;
        try {
            const jobs = await AvatarCleanupModel.find({ nextAttemptAt: { $lte: new Date() } })
                .sort({ nextAttemptAt: 1 }).limit(5);
            for (const job of jobs) {
                try {
                    const filter = { _id: job._id, deleteAsset: job.deleteAsset };
                    if (!job.deleteAsset || !await isAvatarInUse(job._id)) {
                        const backup = job.backup ?? await readAvatarBackup(job._id);
                        if (backup && job.deleteAsset && !job.backup) {
                            await AvatarCleanupModel.updateOne(filter, { $set: { backup } });
                        }

                        if (job.deleteAsset && !await isAvatarInUse(job._id)) {
                            const result = await cloudinary.uploader.destroy(job._id, { ...deliveryOptions, invalidate: true });
                            if (result.result !== 'ok' && result.result !== 'not found') throw new Error('Avatar deletion failed');
                        }
                        if (backup?.versionIds.length) {
                            await (cloudinary.api as BackupAPI).delete_backed_up_assets(backup.assetId, backup.versionIds)
                                .catch(error => { if (!notFound(error)) throw error; });
                        }
                    }
                    await AvatarCleanupModel.deleteOne(filter);
                } catch {
                    await AvatarCleanupModel.updateOne({ _id: job._id }, { nextAttemptAt: new Date(Date.now() + 60_000) });
                    console.error('Avatar cleanup will retry');
                }
            }
        } catch {
            console.error('Avatar cleanup could not load pending work');
        } finally {
            this.running = false;
        }
    }
}

export const avatarCleanupService = new AvatarCleanupService();
