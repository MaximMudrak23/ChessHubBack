import mongoose from 'mongoose';

const backupSchema = new mongoose.Schema({
    assetId: { type: String, required: true },
    versionIds: { type: [String], required: true },
}, { _id: false });

const cleanupSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    deleteAsset: { type: Boolean, required: true },
    nextAttemptAt: { type: Date, required: true, index: true },
    backup: { type: backupSchema },
}, { versionKey: false });

export const AvatarCleanupModel = mongoose.model('AvatarCleanup', cleanupSchema);
