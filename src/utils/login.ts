export const LOGIN_PATTERN = /^[a-z0-9_]{3,24}$/;

export function parseLogin(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const login = value.trim().toLowerCase();
    return LOGIN_PATTERN.test(login) ? login : null;
}
