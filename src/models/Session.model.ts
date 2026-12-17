import mongoose from 'mongoose';

const sessionSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    expiresAt: { type: Date, required: true, expires: 0 },
});

export const SessionModel = mongoose.model('Session', sessionSchema);
