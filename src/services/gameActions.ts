const pendingActions = new Map<string, Promise<void>>();

export async function runGameAction<T>(gameId: string, action: () => Promise<T>): Promise<T> {
    const key = gameId.toLowerCase();
    const result = Promise.resolve(pendingActions.get(key)).then(action);
    const settled = result.then(() => {}, () => {});
    pendingActions.set(key, settled);
    try {
        return await result;
    } finally {
        if (pendingActions.get(key) === settled) pendingActions.delete(key);
    }
}
