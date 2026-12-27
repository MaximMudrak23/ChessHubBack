import 'dotenv/config';
import mongoose from 'mongoose';
import cloudinary from '../src/config/cloudinary';
import { GameModel } from '../src/models/Game.model';
import {
    avatarFolder, enqueueAvatarCleanup, getAvatarPublicId, isAvatarInUse, isManagedAvatarId, readAvatarBackup,
} from '../src/services/avatarCleanup.service';

async function main() {
    const enqueue = process.argv[2] === '--enqueue';
    if (process.argv.length > 3 || (process.argv.length === 3 && !enqueue)) {
        throw new Error('Use no options for a preview or --enqueue to submit cleanup jobs.');
    }

    const uri = process.env.MONGO_URI;
    if (!uri || !process.env.CLOUDINARY_CLOUD_NAME) throw new Error('Database and Cloudinary configuration required.');

    await mongoose.connect(uri, { autoCreate: false, autoIndex: false, serverSelectionTimeoutMS: 8000 });
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
        const response = await cloudinary.api.resources({
            prefix: avatarFolder + '/', resource_type: 'image', type: 'upload',
            max_results: 100, next_cursor: cursor,
        });
        for (const resource of response.resources) {
            if (isManagedAvatarId(resource.public_id)) ids.add(resource.public_id);
        }
        cursor = response.next_cursor;
    } while (cursor);

    const listedIds = new Set(ids);
    // Older games can reference uploads whose public IDs predate the avatar folder path.
    for await (const game of GameModel.find({
        $or: [{ 'white.avatarURL': { $type: 'string' } }, { 'black.avatarURL': { $type: 'string' } }],
    }, { 'white.avatarURL': 1, 'white.playerType': 1, 'white.playerId': 1,
        'black.avatarURL': 1, 'black.playerType': 1, 'black.playerId': 1,
    }).lean().cursor()) {
        for (const player of [game.white, game.black]) {
            if (!player?.playerId) continue;
            const key = player.playerType === 'bot' ? `bots/${player.playerId}` : String(player.playerId);
            const id = getAvatarPublicId(player.avatarURL, key);
            if (id) ids.add(id);
        }
    }

    let unused = 0;
    let missing = 0;
    for (const id of ids) {
        if (!listedIds.has(id) && !await readAvatarBackup(id)) {
            missing++;
            continue;
        }
        const removeOriginal = !await isAvatarInUse(id);
        if (removeOriginal) {
            unused++;
            console.log('Unused avatar', id);
        }
        if (enqueue) await enqueueAvatarCleanup(id, removeOriginal);
    }

    console.log(JSON.stringify({ mode: enqueue ? 'queued' : 'preview', checked: ids.size, unused, missing, keepOriginal: ids.size - unused - missing }));
}

main().catch(error => {
    console.error('Avatar inventory failed', error instanceof Error ? error.name : 'UnknownError');
    process.exitCode = 1;
}).finally(() => mongoose.disconnect());
