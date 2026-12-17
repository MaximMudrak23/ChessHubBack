const defaultClientOrigin = 'http://localhost:5173';

export function getClientOrigin() {
    const production = process.env.NODE_ENV === 'production';
    const value = process.env.CLIENT_URL?.trim() || (production ? '' : defaultClientOrigin);
    const url = URL.parse(value);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash || (production && url.protocol !== 'https:')) {
        throw new Error('CLIENT_URL must be the frontend origin, using HTTPS in production');
    }
    return url.origin;
}

export const CSRF_HEADER = 'x-chesshub-request';
export const EXPECTED_USER_HEADER = 'x-chesshub-user';
