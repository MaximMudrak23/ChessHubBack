import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import { UserModel } from '../models/User.model';
import { KeyModel } from '../models/Key.model';
import { issueSession } from './session.service';
import { getSelfUserDTO } from '../dtos/user.dto';

class AuthService {
    async register(login: string, password: string, key: string, device: string, previousId?: string) {
        if (!await KeyModel.exists({ code: key })) throw new Error('INVALID KEY');
        const hashedPassword = await bcrypt.hash(password, 10);

        return mongoose.connection.transaction(async session => {
            const invite = await KeyModel.findOneAndDelete({ code: key }, { session });
            if (!invite) throw new Error('INVALID KEY');

            const name = `User${Math.floor(Math.random() * 100_000)}`;
            const user = await new UserModel({ name, login, password: hashedPassword }).save({ session });
            return { session: await issueSession(user._id, { device, transaction: session, previousId }), user: getSelfUserDTO(user) };
        });
    }

    async login(login: string, password: string, device: string, previousId?: string) {
        const user = await UserModel.findOne({ login });
        if (!user || !await bcrypt.compare(password, user.password)) {
            throw new Error('INVALID CREDENTIALS');
        }
        const session = previousId
            ? await mongoose.connection.transaction(transaction => issueSession(user._id, { device, transaction, previousId }))
            : await issueSession(user._id, { device });
        return { session, user: getSelfUserDTO(user) };
    }
}

export const authService = new AuthService();
