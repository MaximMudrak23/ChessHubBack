import { Response } from 'express';
import { AuthRequest } from '../middleware/auth.middleware';
import { adminService } from '../services/admin.service';
import { isObjectIdOrHexString } from 'mongoose';

// USERS
export async function getAdminUsers(req: AuthRequest, res: Response) {
    try {
        const existingUsers = await adminService.getAllUsers();
        return res.status(200).json({
            message: 'Users received',
            users: existingUsers,
        });
    } catch (error) {
        console.log('GET ADMIN USERS ERROR:', error);
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function deleteAdminUser(req: AuthRequest, res: Response) {
    try {
        const id = String(req.params.id);

        if (id === req.userId) return res.status(400).json({ message: 'You cannot delete yourself' });

        await adminService.deleteUser(id);

        return res.status(200).json({ message: 'User deleted' });
    } catch (error: any) {
        console.log('DELETE ADMIN USER ERROR:', error);
        if (error.message === 'USER NOT FOUND') return res.status(404).json({ message: 'User not found' });
        return res.status(500).json({ message: 'Server error' });
    }
}

// KEYS
export async function getAdminKeys(_: AuthRequest, res: Response) {
    try {
        const existingKeys = await adminService.getAllKeys();
        return res.status(200).json({
            message: 'Keys received',
            keys: existingKeys,
        });
    } catch (error) {
        console.log('GET ADMIN KEYS ERROR:', error);
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function createAdminKey(_: AuthRequest, res: Response) {
    try {
        const existingKey = await adminService.createKey();
        return res.status(201).json({ key: existingKey });
    } catch (error) {
        console.log('CREATE ADMIN KEY ERROR:', error);
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function deleteAdminKey(req: AuthRequest, res: Response) {
    try {
        const id = String(req.params.id);

        await adminService.deleteKey(id);

        return res.status(200).json({ message: 'Key deleted' });
    } catch (error: any) {
        console.log('DELETE ADMIN KEY ERROR:', error);
        if (error.message === 'KEY NOT FOUND') return res.status(404).json({ message: 'Key not found' });
        return res.status(500).json({ message: 'Server error' });
    }
}

// BOTS
export async function getAdminBots(_: AuthRequest, res: Response) {
    try {
        const existingBots = await adminService.getAllBots();
        return res.status(200).json({
            message: 'Bots received',
            bots: existingBots
        });
    } catch (error) {
        console.log('GET ADMIN BOTS ERROR:', error);

        return res.status(500).json({
            message: 'Server error',
        });
    }
}

export async function createAdminBot(req: AuthRequest, res: Response) {
    try {
        const { name, engine, skillLevel } = req.body ?? {};

        if (typeof name !== 'string') {
            return res.status(400).json({ message: 'Bot name must be a string' });
        }

        const trimmedName = name.trim();

        if (!trimmedName) {
            return res.status(400).json({ message: 'Bot name is required' });
        }

        if (trimmedName.length > 24) {
            return res.status(400).json({ message: 'Bot name must be between 1 and 24 characters' });
        }

        const allowedEngines = ['stockfish', 'komodo', 'dragon', 'reckless'];

        if (!allowedEngines.includes(engine)) {
            return res.status(400).json({ message: 'Invalid engine' });
        }

        const skill = Number(skillLevel);

        if (!Number.isInteger(skill)) {
            return res.status(400).json({ message: 'Skill level must be an integer' });
        }

        const isStockfish = engine === 'stockfish';
        const minSkill = isStockfish ? 0 : 1;
        const maxSkill = engine === 'reckless' ? 1 : isStockfish ? 20 : 25;

        if (skill < minSkill || skill > maxSkill) {
            return res.status(400).json({
                message: `Skill level must be between ${minSkill} and ${maxSkill}`,
            });
        }

        const newBot = await adminService.createBot(trimmedName, engine, skill, req.file?.buffer);

        return res.status(201).json({
            message: 'Bot created',
            bot: newBot,
        });
    } catch (error: any) {
        console.log('CREATE ADMIN BOT ERROR:', error);
        if (error.http_code === 400) {
            return res.status(400).json({ message: 'Invalid avatar image' });
        }
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function updateAdminBot(req: AuthRequest, res: Response) {
    try {
        const id = String(req.params.id);
        const { name } = req.body ?? {};

        if (!isObjectIdOrHexString(id)) {
            return res.status(400).json({ message: 'Invalid bot ID' });
        }

        if (name === undefined && !req.file) {
            return res.status(400).json({ message: 'Bot name or avatar is required' });
        }

        if (name !== undefined) {
            if (typeof name !== 'string') {
                return res.status(400).json({ message: 'Bot name must be a string' });
            }

            if (!name.trim() || name.trim().length > 24) {
                return res.status(400).json({ message: 'Bot name must be between 1 and 24 characters' });
            }
        }

        const updatedBot = await adminService.updateBot(id, name?.trim(), req.file?.buffer);

        return res.status(200).json({
            message: 'Bot updated',
            bot: updatedBot,
        });
    } catch (error: any) {
        console.log('UPDATE ADMIN BOT ERROR:', error);

        if (error.message === 'BOT NOT FOUND') {
            return res.status(404).json({ message: 'Bot not found' });
        }
        if (error.http_code === 400) {
            return res.status(400).json({ message: 'Invalid avatar image' });
        }

        return res.status(500).json({ message: 'Server error' });
    }
}

export async function deleteAdminBot(req: AuthRequest, res: Response) {
    try {
        const id = String(req.params.id);
        if (!isObjectIdOrHexString(id)) return res.status(400).json({ message: 'Invalid bot ID' });

        await adminService.deleteBot(id);

        return res.status(200).json({ message: 'Bot deleted' });
    } catch (error: any) {
        console.log('DELETE ADMIN BOT ERROR:', error);
        
        if (error.message === 'BOT NOT FOUND') {
            return res.status(404).json({ message: 'Bot not found' });
        }
        if (error.message === 'BOT HAS ACTIVE GAME') {
            return res.status(400).json({ message: 'Cannot delete bot while playing' });
        }

        return res.status(500).json({ message: 'Server error' });
    }
}

export async function disableAdminBot(req: AuthRequest, res: Response) {
    try {
        const id = String(req.params.id);
        if (!isObjectIdOrHexString(id)) return res.status(400).json({ message: 'Invalid bot ID' });

        const existingBot = await adminService.disableBot(id);

        return res.status(200).json({
            message: existingBot.status === 'disabled' ? 'Bot disabled' : 'Bot will be disabled after game',
            bot: existingBot,
        });
    } catch (error: any) {
        console.log('DISABLE BOT ERROR:', error);

        if (error.message === 'BOT NOT FOUND') {
            return res.status(404).json({ message: 'Bot not found' });
        }
        if (error.message === 'BOT ALREADY DISABLED') {
            return res.status(400).json({ message: 'Bot already disabled' });
        }
        
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function activateAdminBot(req: AuthRequest, res: Response) {
    try {
        const id = String(req.params.id);
        if (!isObjectIdOrHexString(id)) return res.status(400).json({ message: 'Invalid bot ID' });

        const existingBot = await adminService.activateBot(id);

        return res.status(200).json({
            message: 'Bot activated',
            bot: existingBot,
        });
    } catch (error: any) {
        console.log('ACTIVATE BOT ERROR:', error);
        
        if (error.message === 'BOT NOT FOUND') {
            return res.status(404).json({ message: 'Bot not found' });
        }
        if (error.message === 'BOT NOT DISABLED') {
            return res.status(400).json({ message: 'Bot is not disabled' });
        }
        
        return res.status(500).json({ message: 'Server error' });
    }
}
