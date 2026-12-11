import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.middleware';
import { upload } from '../middleware/upload.middleware';
import { updateProfile, updateAvatar, updateBackground, updateSong, updateAppearance, updateGameplay } from '../controllers/user.controller';

const router = Router();

router.patch('/appearance', authMiddleware, updateAppearance);
router.patch('/gameplay', authMiddleware, updateGameplay);
router.patch('/profile', authMiddleware, updateProfile);
router.patch('/avatar', authMiddleware, upload.single('avatar'), updateAvatar);
router.patch('/profile-background', authMiddleware, updateBackground);
router.patch('/song', authMiddleware, updateSong);

export default router;
