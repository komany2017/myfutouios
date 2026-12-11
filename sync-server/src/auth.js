import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

const DEFAULT_SECRET = 'dev-only-secret-change-me';

/** 固定的假哈希，用于“账号不存在”时消耗等量时间，避免时间侧信道 */
export const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 10);

export function jwtSecret() {
    return process.env.JWT_SECRET || DEFAULT_SECRET;
}

export function usingDefaultSecret() {
    return jwtSecret() === DEFAULT_SECRET;
}

export async function hashPassword(password) {
    return bcrypt.hash(password, 10);
}

export async function checkPassword(password, hash) {
    return bcrypt.compare(password, hash);
}

export function signToken(user) {
    return jwt.sign(
        { sub: user.id, username: user.username },
        jwtSecret(),
        { expiresIn: process.env.TOKEN_TTL || '30d' }
    );
}

export function verifyToken(token) {
    return jwt.verify(token, jwtSecret());
}

/** Express 中间件：要求 Authorization: Bearer <token> */
export function requireAuth(store) {
    return async (req, res, next) => {
        try {
            const header = req.get('authorization') || '';
            const match = /^Bearer\s+(.+)$/i.exec(header);
            if (!match) return res.status(401).json({ error: '缺少访问令牌' });

            let payload;
            try {
                payload = verifyToken(match[1]);
            } catch {
                return res.status(401).json({ error: '令牌无效或已过期' });
            }

            const user = await store.findUserById(payload.sub);
            if (!user) return res.status(401).json({ error: '账号不存在' });

            req.user = { id: user.id, username: user.username };
            next();
        } catch (error) {
            next(error);
        }
    };
}
