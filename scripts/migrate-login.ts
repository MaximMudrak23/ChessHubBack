import mongoose from 'mongoose';
import { parseLogin } from '../src/utils/login';

class MigrationError extends Error {}

async function migrate() {
    const [email, requestedLogin, mode] = process.argv.slice(2);
    const login = parseLogin(requestedLogin);
    if (!email || !login || !process.env.MONGO_URI || (mode !== undefined && mode !== '--apply')) {
        throw new MigrationError('Provide the legacy email, the new login and optionally --apply.');
    }

    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 8000 });
    const users = mongoose.connection.db!.collection('users');
    const before = await users.findOne({ email }, { projection: { login: 1, password: 1 } });
    if (!before) {
        const migrated = await users.findOne({ login, email: { $exists: false } }, { projection: { _id: 1 } });
        if (migrated && await users.countDocuments() === 1) {
            console.log('The only account already uses the requested login.');
            return;
        }
        throw new MigrationError('The original account was not found.');
    }
    if (await users.countDocuments() !== 1 || (before.login && before.login !== login)) {
        throw new MigrationError('Expected one account and no conflicting login.');
    }

    const indexes = await users.indexes();
    const legacyIndexes = indexes.filter(index =>
        index.unique && index.key.email === 1 && Object.keys(index.key).length === 1);
    if (mode !== '--apply') {
        console.log('Matched one account. The selected login is available.');
        return;
    }

    await users.createIndex({ login: 1 }, { unique: true });
    for (const index of legacyIndexes) await users.dropIndex(index.name!);

    const updated = await users.updateOne({ _id: before._id, email }, {
        $set: { login }, $unset: { email: '' },
    });
    const after = await users.findOne({ _id: before._id }, { projection: { login: 1, password: 1, email: 1 } });
    if (updated.matchedCount !== 1 || after?.login !== login || 'email' in after || after.password !== before.password) {
        throw new MigrationError('Could not verify the migrated account.');
    }
    console.log('Migrated one account. The account ID and password hash are unchanged.');
}

migrate().catch((error: unknown) => {
    // Connection errors can contain private configuration.
    console.error('Migration failed.', error instanceof Error ? error.name : '');
    if (error instanceof MigrationError) console.error(error.message);
    process.exitCode = 1;
}).finally(() => mongoose.disconnect());
